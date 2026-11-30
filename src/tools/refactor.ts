import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  parseBpmn,
  serializeBpmn,
  moddle,
  getAllProcesses,
  applyAutoLayout,
  categorizeElements,
  BpmnDefinitions,
  BpmnProcess,
  BpmnElement,
  SequenceFlow,
  ELEMENT_TYPES,
} from "../bpmn-utils.js";
import * as fs from "fs/promises";

// ─── Helpers ─────────────────────────────────────────────────────────

function findElementById(
  processes: BpmnProcess[],
  id: string
): { element: BpmnElement; process: BpmnProcess } | null {
  for (const proc of processes) {
    for (const el of proc.flowElements || []) {
      if (el.id === id) return { element: el, process: proc };
    }
  }
  return null;
}

// ─── Refactoring passes ─────────────────────────────────────────────

/**
 * Remove superfluous gateways: gateways with exactly 1 incoming and 1 outgoing flow.
 * Re-wires the upstream flow to point directly at the downstream element.
 */
function removeSuperflousGateways(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const gatewayTypes = new Set([
    ELEMENT_TYPES.EXCLUSIVE_GATEWAY,
    ELEMENT_TYPES.PARALLEL_GATEWAY,
    ELEMENT_TYPES.INCLUSIVE_GATEWAY,
    ELEMENT_TYPES.EVENT_BASED_GATEWAY,
    ELEMENT_TYPES.COMPLEX_GATEWAY,
  ]);

  let didChange = true;
  while (didChange) {
    didChange = false;
    const snapshot: BpmnElement[] = [...process.flowElements];
    for (const el of snapshot) {
      if (!gatewayTypes.has(el.$type as any)) continue;

      const node = el as any;
      const incomingFlows: any[] = node.incoming || [];
      const outgoingFlows: any[] = node.outgoing || [];

      if (incomingFlows.length !== 1 || outgoingFlows.length !== 1) continue;

      const inFlow = incomingFlows[0] as SequenceFlow;
      const outFlow = outgoingFlows[0] as SequenceFlow;
      const source = inFlow.sourceRef as any;
      const target = outFlow.targetRef as any;

      if (!source || !target) continue;

      // Re-wire: make the incoming flow point to the gateway's target
      inFlow.targetRef = target as BpmnElement;

      // Update target's incoming: replace outFlow with inFlow
      if (target.incoming) {
        const idx = (target.incoming as any[]).indexOf(outFlow);
        if (idx !== -1) target.incoming[idx] = inFlow;
      }

      // Remove the gateway and its outgoing flow from the process
      const idsToRemove = new Set<string | undefined>([el.id, outFlow.id]);
      process.flowElements = process.flowElements!.filter(
        (fe: BpmnElement) => !idsToRemove.has(fe.id)
      );

      // Clean stale refs from remaining elements
      for (const remaining of process.flowElements) {
        const n = remaining as any;
        if (n.incoming)
          n.incoming = n.incoming.filter((f: any) => !idsToRemove.has(f.id));
        if (n.outgoing)
          n.outgoing = n.outgoing.filter((f: any) => !idsToRemove.has(f.id));
      }

      changes.push(
        `Removed superfluous gateway '${el.id}' (${el.name || el.$type.replace("bpmn:", "")})`
      );
      didChange = true;
      break; // restart scan since array mutated
    }
  }

  return changes;
}

/**
 * Remove duplicate sequence flows (same source + target).
 * Keeps the first one found.
 */
function removeDuplicateFlows(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const seen = new Set<string>();
  const toRemove: BpmnElement[] = [];

  for (const el of process.flowElements) {
    if (el.$type !== ELEMENT_TYPES.SEQUENCE_FLOW) continue;
    const flow = el as SequenceFlow;
    const key = `${flow.sourceRef?.id}->${flow.targetRef?.id}`;
    if (seen.has(key)) {
      toRemove.push(el);
    } else {
      seen.add(key);
    }
  }

  for (const el of toRemove) {
    const idx = process.flowElements.indexOf(el);
    if (idx !== -1) process.flowElements.splice(idx, 1);

    // Clean incoming/outgoing refs
    for (const remaining of process.flowElements) {
      const n = remaining as any;
      if (n.incoming)
        n.incoming = n.incoming.filter((f: any) => f.id !== el.id);
      if (n.outgoing)
        n.outgoing = n.outgoing.filter((f: any) => f.id !== el.id);
    }

    changes.push(`Removed duplicate flow '${el.id}'`);
  }

  return changes;
}

/**
 * Remove orphaned sequence flows (source or target missing).
 */
function removeOrphanedFlows(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const elementIds = new Set(
    process.flowElements
      .filter((e) => e.$type !== ELEMENT_TYPES.SEQUENCE_FLOW)
      .map((e) => e.id)
      .filter(Boolean)
  );

  const toRemove: BpmnElement[] = [];
  for (const el of process.flowElements) {
    if (el.$type !== ELEMENT_TYPES.SEQUENCE_FLOW) continue;
    const flow = el as SequenceFlow;
    const srcOk = flow.sourceRef?.id && elementIds.has(flow.sourceRef.id);
    const tgtOk = flow.targetRef?.id && elementIds.has(flow.targetRef.id);
    if (!srcOk || !tgtOk) {
      toRemove.push(el);
    }
  }

  for (const el of toRemove) {
    const idx = process.flowElements.indexOf(el);
    if (idx !== -1) process.flowElements.splice(idx, 1);
    changes.push(`Removed orphaned flow '${el.id}'`);
  }

  return changes;
}

/**
 * Remove disconnected elements (not reachable from any start and not reaching any end).
 */
function removeDisconnectedElements(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const elements = process.flowElements.filter(
    (e) => e.$type !== ELEMENT_TYPES.SEQUENCE_FLOW
  );
  const flows = process.flowElements.filter(
    (e) => e.$type === ELEMENT_TYPES.SEQUENCE_FLOW
  ) as SequenceFlow[];

  if (elements.length === 0) return changes;

  // Build adjacency
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const el of elements) {
    if (el.id) {
      outgoing.set(el.id, []);
      incoming.set(el.id, []);
    }
  }
  for (const flow of flows) {
    const src = flow.sourceRef?.id;
    const tgt = flow.targetRef?.id;
    if (src && tgt) {
      outgoing.get(src)?.push(tgt);
      incoming.get(tgt)?.push(src);
    }
  }

  // Forward BFS from starts
  const starts = elements
    .filter((e) => e.$type === ELEMENT_TYPES.START_EVENT)
    .map((e) => e.id!)
    .filter(Boolean);

  const reachableFromStart = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (reachableFromStart.has(id)) continue;
    reachableFromStart.add(id);
    for (const next of outgoing.get(id) || []) {
      if (!reachableFromStart.has(next)) queue.push(next);
    }
  }

  // Backward BFS from ends
  const ends = elements
    .filter((e) => e.$type === ELEMENT_TYPES.END_EVENT)
    .map((e) => e.id!)
    .filter(Boolean);

  const canReachEnd = new Set<string>();
  const queue2 = [...ends];
  while (queue2.length > 0) {
    const id = queue2.shift()!;
    if (canReachEnd.has(id)) continue;
    canReachEnd.add(id);
    for (const prev of incoming.get(id) || []) {
      if (!canReachEnd.has(prev)) queue2.push(prev);
    }
  }

  // An element is connected if reachable from start OR can reach end
  // (we're generous — only remove truly isolated elements)
  const connected = new Set<string>();
  for (const el of elements) {
    if (
      el.id &&
      (reachableFromStart.has(el.id) || canReachEnd.has(el.id))
    ) {
      connected.add(el.id);
    }
  }

  // Don't remove start/end events even if disconnected (structural requirement)
  const toRemoveIds = new Set<string>();
  for (const el of elements) {
    if (
      el.id &&
      !connected.has(el.id) &&
      el.$type !== ELEMENT_TYPES.START_EVENT &&
      el.$type !== ELEMENT_TYPES.END_EVENT
    ) {
      toRemoveIds.add(el.id);
    }
  }

  if (toRemoveIds.size === 0) return changes;

  // Also remove flows connected to removed elements
  for (const flow of flows) {
    if (
      toRemoveIds.has(flow.sourceRef?.id || "") ||
      toRemoveIds.has(flow.targetRef?.id || "")
    ) {
      toRemoveIds.add(flow.id!);
    }
  }

  process.flowElements = process.flowElements.filter(
    (e) => !toRemoveIds.has(e.id || "")
  );

  // Clean incoming/outgoing refs
  for (const el of process.flowElements) {
    const n = el as any;
    if (n.incoming)
      n.incoming = n.incoming.filter((f: any) => !toRemoveIds.has(f.id));
    if (n.outgoing)
      n.outgoing = n.outgoing.filter((f: any) => !toRemoveIds.has(f.id));
  }

  const removedCount = toRemoveIds.size;
  if (removedCount > 0) {
    changes.push(`Removed ${removedCount} disconnected element(s)/flow(s)`);
  }

  return changes;
}

/**
 * Fix implicit splits: tasks with >1 outgoing flow → insert an exclusive gateway.
 */
function fixImplicitSplits(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const taskTypes = new Set([
    ELEMENT_TYPES.TASK,
    ELEMENT_TYPES.USER_TASK,
    ELEMENT_TYPES.SERVICE_TASK,
    ELEMENT_TYPES.SCRIPT_TASK,
    ELEMENT_TYPES.SEND_TASK,
    ELEMENT_TYPES.RECEIVE_TASK,
    ELEMENT_TYPES.MANUAL_TASK,
    ELEMENT_TYPES.BUSINESS_RULE_TASK,
  ]);

  for (const el of [...process.flowElements]) {
    if (!taskTypes.has(el.$type as any)) continue;
    const node = el as any;
    const outgoing: any[] = node.outgoing || [];
    if (outgoing.length <= 1) continue;

    // Create a gateway after this task
    const gwId = `Gateway_split_${el.id}`;
    const gwName = el.name ? `${el.name}?` : "Decision";
    const gateway = moddle.create("bpmn:ExclusiveGateway", {
      id: gwId,
      name: gwName,
    });
    (gateway as any).incoming = [];
    (gateway as any).outgoing = [];

    // Create a flow from task to gateway
    const linkFlowId = `Flow_${el.id}_to_${gwId}`;
    const linkFlow = moddle.create("bpmn:SequenceFlow", {
      id: linkFlowId,
      sourceRef: el,
      targetRef: gateway,
    });

    // Move all outgoing flows from the task to the gateway
    for (const flow of outgoing) {
      flow.sourceRef = gateway;
      (gateway as any).outgoing.push(flow);
    }
    (gateway as any).incoming.push(linkFlow);

    // Replace task's outgoing with just the link flow
    node.outgoing = [linkFlow];

    process.flowElements.push(gateway, linkFlow);
    changes.push(
      `Inserted ExclusiveGateway '${gwId}' to fix implicit split at '${el.id}'`
    );
  }

  return changes;
}

/**
 * Fix gateway-join-fork: a gateway that both joins (>1 incoming) and forks (>1 outgoing)
 * should be split into two gateways.
 */
function fixGatewayJoinFork(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const gatewayTypes = new Set([
    ELEMENT_TYPES.EXCLUSIVE_GATEWAY,
    ELEMENT_TYPES.PARALLEL_GATEWAY,
    ELEMENT_TYPES.INCLUSIVE_GATEWAY,
    ELEMENT_TYPES.EVENT_BASED_GATEWAY,
    ELEMENT_TYPES.COMPLEX_GATEWAY,
  ]);

  let changed = true;
  while (changed) {
    changed = false;
    for (const el of [...process.flowElements]) {
      if (!gatewayTypes.has(el.$type as any)) continue;
      const node = el as any;
      const incoming: any[] = node.incoming || [];
      const outgoing: any[] = node.outgoing || [];

      if (incoming.length <= 1 || outgoing.length <= 1) continue;

      // Split: keep this as the join, create a new fork gateway
      const forkId = `${el.id}_fork`;
      const forkGw = moddle.create(el.$type, {
        id: forkId,
        name: el.name ? `${el.name} (fork)` : "",
      });
      (forkGw as any).incoming = [];
      (forkGw as any).outgoing = [];

      // Create linking flow
      const linkFlowId = `Flow_${el.id}_to_${forkId}`;
      const linkFlow = moddle.create("bpmn:SequenceFlow", {
        id: linkFlowId,
        sourceRef: el,
        targetRef: forkGw,
      });

      // Move outgoing flows to fork gateway
      for (const flow of outgoing) {
        flow.sourceRef = forkGw;
        (forkGw as any).outgoing.push(flow);
      }
      (forkGw as any).incoming.push(linkFlow);

      // Original gateway keeps only the link as outgoing
      node.outgoing = [linkFlow];
      if (el.name) el.name = `${el.name} (join)`;

      process.flowElements.push(forkGw, linkFlow);
      changes.push(
        `Split gateway '${el.id}' into join + fork '${forkId}'`
      );
      changed = true;
      break;
    }
  }

  return changes;
}

/**
 * Fix fake joins: non-gateway elements with multiple incoming flows from
 * different sources. Insert an exclusive gateway before them.
 */
function fixFakeJoins(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const gatewayTypes = new Set([
    ELEMENT_TYPES.EXCLUSIVE_GATEWAY,
    ELEMENT_TYPES.PARALLEL_GATEWAY,
    ELEMENT_TYPES.INCLUSIVE_GATEWAY,
    ELEMENT_TYPES.EVENT_BASED_GATEWAY,
    ELEMENT_TYPES.COMPLEX_GATEWAY,
  ]);

  for (const el of [...process.flowElements]) {
    // Skip gateways and flows — only fix tasks, events, etc.
    if (gatewayTypes.has(el.$type as any)) continue;
    if (el.$type === ELEMENT_TYPES.SEQUENCE_FLOW) continue;

    const node = el as any;
    const incoming: any[] = node.incoming || [];
    if (incoming.length <= 1) continue;

    // Check that the incoming flows come from different sources
    const sources = new Set(
      incoming.map((f: any) => f.sourceRef?.id).filter(Boolean)
    );
    if (sources.size <= 1) continue;

    // Insert a join gateway before this element
    const gwId = `Gateway_join_${el.id}`;
    const gateway = moddle.create("bpmn:ExclusiveGateway", {
      id: gwId,
      name: "Merge",
    });
    (gateway as any).incoming = [];
    (gateway as any).outgoing = [];

    // Create a flow from gateway to this element
    const linkFlowId = `Flow_${gwId}_to_${el.id}`;
    const linkFlow = moddle.create("bpmn:SequenceFlow", {
      id: linkFlowId,
      sourceRef: gateway,
      targetRef: el,
    });

    // Move all incoming flows to point at the gateway instead
    for (const flow of incoming) {
      flow.targetRef = gateway;
      (gateway as any).incoming.push(flow);
    }
    (gateway as any).outgoing.push(linkFlow);

    // Replace element's incoming with just the link flow
    node.incoming = [linkFlow];

    process.flowElements.push(gateway, linkFlow);
    changes.push(
      `Inserted join gateway '${gwId}' before '${el.id}' (${el.name || el.$type.replace("bpmn:", "")})`
    );
  }

  return changes;
}

/**
 * Add missing labels: ensure all gateway outgoing flows from splitting gateways
 * have at least a label. Uses condition expression body as fallback label.
 */
function fixMissingFlowLabels(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  const gatewayTypes = new Set([
    ELEMENT_TYPES.EXCLUSIVE_GATEWAY,
    ELEMENT_TYPES.PARALLEL_GATEWAY,
    ELEMENT_TYPES.INCLUSIVE_GATEWAY,
    ELEMENT_TYPES.EVENT_BASED_GATEWAY,
    ELEMENT_TYPES.COMPLEX_GATEWAY,
  ]);

  for (const el of process.flowElements) {
    if (!gatewayTypes.has(el.$type as any)) continue;
    const node = el as any;
    const outgoing: any[] = node.outgoing || [];
    if (outgoing.length <= 1) continue;

    // Skip parallel gateways — all branches are always taken, no labels needed
    if (el.$type === ELEMENT_TYPES.PARALLEL_GATEWAY) continue;

    // For exclusive/inclusive gateways, label flows
    for (let i = 0; i < outgoing.length; i++) {
      const flow = outgoing[i];
      if (flow.name) continue; // already labeled

      // Try condition expression body first
      const condExpr = flow.conditionExpression;
      if (condExpr) {
        const body =
          typeof condExpr === "string"
            ? condExpr
            : condExpr.body || condExpr.text || "";
        if (body) {
          flow.name = body;
          changes.push(
            `Added label '${body}' to flow '${flow.id}' from condition`
          );
          continue;
        }
      }

      // Fall back to target element name
      const target = flow.targetRef;
      if (target?.name) {
        flow.name = target.name;
        changes.push(
          `Added label '${target.name}' to flow '${flow.id}' from target name`
        );
      } else if (target?.$type === ELEMENT_TYPES.END_EVENT) {
        flow.name = target.name || "End";
        changes.push(
          `Added label '${flow.name}' to flow '${flow.id}'`
        );
      } else {
        // Generic label based on position
        flow.name = i === 0 ? "Yes" : i === 1 ? "No" : `Option ${i + 1}`;
        changes.push(
          `Added label '${flow.name}' to flow '${flow.id}'`
        );
      }
    }
  }

  return changes;
}

/**
 * Add default flow to exclusive gateways that have conditional outgoing flows
 * but no default flow designated.
 */
function fixConditionalFlows(process: BpmnProcess): string[] {
  const changes: string[] = [];
  if (!process.flowElements) return changes;

  for (const el of process.flowElements) {
    if (el.$type !== ELEMENT_TYPES.EXCLUSIVE_GATEWAY) continue;
    const gw = el as any;
    const outgoing: any[] = gw.outgoing || [];
    if (outgoing.length <= 1) continue;
    if (gw.default) continue; // already has a default

    // Check if there are conditional flows
    const conditionalFlows = outgoing.filter(
      (f: any) => f.conditionExpression
    );
    const unconditionalFlows = outgoing.filter(
      (f: any) => !f.conditionExpression
    );

    // If all flows have conditions, or if there's exactly 1 unconditional, designate it as default
    if (conditionalFlows.length > 0 && unconditionalFlows.length === 1) {
      gw.default = unconditionalFlows[0];
      if (!unconditionalFlows[0].name) {
        unconditionalFlows[0].name = "default";
      }
      changes.push(
        `Set flow '${unconditionalFlows[0].id}' as default for gateway '${el.id}'`
      );
    }
  }

  return changes;
}

/**
 * Normalize IDs to readable, consistent names.
 */
function normalizeIds(
  process: BpmnProcess,
  counters: Record<string, number>
): { mappings: Array<{ oldId: string; newId: string }>; changes: string[] } {
  const mappings: Array<{ oldId: string; newId: string }> = [];
  const changes: string[] = [];
  const elements = process.flowElements || [];

  function nextId(prefix: string): string {
    counters[prefix] = (counters[prefix] || 0) + 1;
    return `${prefix}_${String(counters[prefix]).padStart(4, "0")}`;
  }

  // Non-flow elements first
  for (const el of elements) {
    if (el.$type === ELEMENT_TYPES.SEQUENCE_FLOW) continue;
    const oldId = el.id;
    if (!oldId) continue;

    let prefix: string;
    switch (el.$type) {
      case ELEMENT_TYPES.START_EVENT:
        prefix = "StartEvent";
        break;
      case ELEMENT_TYPES.END_EVENT:
        prefix = "EndEvent";
        break;
      case ELEMENT_TYPES.INTERMEDIATE_CATCH_EVENT:
        prefix = "CatchEvent";
        break;
      case ELEMENT_TYPES.INTERMEDIATE_THROW_EVENT:
        prefix = "ThrowEvent";
        break;
      case ELEMENT_TYPES.BOUNDARY_EVENT:
        prefix = "BoundaryEvent";
        break;
      case ELEMENT_TYPES.TASK:
        prefix = "Task";
        break;
      case ELEMENT_TYPES.USER_TASK:
        prefix = "UserTask";
        break;
      case ELEMENT_TYPES.SERVICE_TASK:
        prefix = "ServiceTask";
        break;
      case ELEMENT_TYPES.SCRIPT_TASK:
        prefix = "ScriptTask";
        break;
      case ELEMENT_TYPES.SEND_TASK:
        prefix = "SendTask";
        break;
      case ELEMENT_TYPES.RECEIVE_TASK:
        prefix = "ReceiveTask";
        break;
      case ELEMENT_TYPES.MANUAL_TASK:
        prefix = "ManualTask";
        break;
      case ELEMENT_TYPES.BUSINESS_RULE_TASK:
        prefix = "BRTask";
        break;
      case ELEMENT_TYPES.SUB_PROCESS:
        prefix = "SubProcess";
        break;
      case ELEMENT_TYPES.CALL_ACTIVITY:
        prefix = "CallActivity";
        break;
      case ELEMENT_TYPES.EXCLUSIVE_GATEWAY:
        prefix = "ExclGateway";
        break;
      case ELEMENT_TYPES.PARALLEL_GATEWAY:
        prefix = "ParallelGateway";
        break;
      case ELEMENT_TYPES.INCLUSIVE_GATEWAY:
        prefix = "InclGateway";
        break;
      case ELEMENT_TYPES.EVENT_BASED_GATEWAY:
        prefix = "EventGateway";
        break;
      case ELEMENT_TYPES.COMPLEX_GATEWAY:
        prefix = "ComplexGateway";
        break;
      default:
        prefix = el.$type.replace("bpmn:", "");
    }

    const newId = nextId(prefix);
    mappings.push({ oldId, newId });
    el.id = newId;
  }

  // Flows
  for (const el of elements) {
    if (el.$type !== ELEMENT_TYPES.SEQUENCE_FLOW) continue;
    const oldId = el.id;
    if (!oldId) continue;
    const newId = nextId("Flow");
    mappings.push({ oldId, newId });
    el.id = newId;
  }

  if (mappings.length > 0) {
    changes.push(`Normalized ${mappings.length} element ID(s)`);
  }

  return { mappings, changes };
}

/**
 * Sort flow elements logically.
 */
function sortFlowElements(process: BpmnProcess): void {
  if (!process.flowElements) return;

  const ORDER: Record<string, number> = {
    [ELEMENT_TYPES.START_EVENT]: 0,
    [ELEMENT_TYPES.INTERMEDIATE_CATCH_EVENT]: 1,
    [ELEMENT_TYPES.INTERMEDIATE_THROW_EVENT]: 1,
    [ELEMENT_TYPES.BOUNDARY_EVENT]: 1,
    [ELEMENT_TYPES.TASK]: 2,
    [ELEMENT_TYPES.USER_TASK]: 2,
    [ELEMENT_TYPES.SERVICE_TASK]: 2,
    [ELEMENT_TYPES.SCRIPT_TASK]: 2,
    [ELEMENT_TYPES.SEND_TASK]: 2,
    [ELEMENT_TYPES.RECEIVE_TASK]: 2,
    [ELEMENT_TYPES.MANUAL_TASK]: 2,
    [ELEMENT_TYPES.BUSINESS_RULE_TASK]: 2,
    [ELEMENT_TYPES.SUB_PROCESS]: 2,
    [ELEMENT_TYPES.CALL_ACTIVITY]: 2,
    [ELEMENT_TYPES.EXCLUSIVE_GATEWAY]: 3,
    [ELEMENT_TYPES.PARALLEL_GATEWAY]: 3,
    [ELEMENT_TYPES.INCLUSIVE_GATEWAY]: 3,
    [ELEMENT_TYPES.EVENT_BASED_GATEWAY]: 3,
    [ELEMENT_TYPES.COMPLEX_GATEWAY]: 3,
    [ELEMENT_TYPES.END_EVENT]: 4,
    [ELEMENT_TYPES.SEQUENCE_FLOW]: 5,
  };

  process.flowElements.sort((a, b) => {
    const oa = ORDER[a.$type] ?? 10;
    const ob = ORDER[b.$type] ?? 10;
    if (oa !== ob) return oa - ob;
    return (a.id || "").localeCompare(b.id || "");
  });
}

// ─── Tool Registration ──────────────────────────────────────────────

export function registerRefactorTool(server: McpServer) {
  server.tool(
    "bpmn_refactor",
    "Automatically refactor a BPMN 2.0 diagram to maximize quality scores. Fixes structural issues (superfluous gateways, duplicate flows, disconnected elements, implicit splits, gateway join-fork anti-patterns, missing default flows), improves labeling (adds labels from condition expressions), normalizes IDs, sorts elements, and applies auto-layout. Designed to bring benchmark scores to 100/100.",
    {
      source: z
        .string()
        .describe(
          "Either a file path to a .bpmn file, or raw BPMN XML content"
        ),
      sourceType: z
        .enum(["file", "xml"])
        .default("xml")
        .describe("Whether source is a file path or raw XML string"),
      fixes: z
        .object({
          removeSuperflousGateways: z
            .boolean()
            .default(true)
            .describe("Remove gateways with exactly 1 incoming and 1 outgoing flow"),
          removeDuplicateFlows: z
            .boolean()
            .default(true)
            .describe("Remove duplicate sequence flows (same source+target)"),
          removeOrphanedFlows: z
            .boolean()
            .default(true)
            .describe("Remove flows referencing non-existent elements"),
          removeDisconnected: z
            .boolean()
            .default(true)
            .describe("Remove elements not reachable from start or end events"),
          fixImplicitSplits: z
            .boolean()
            .default(true)
            .describe("Insert gateways where tasks have multiple outgoing flows"),
          fixGatewayJoinFork: z
            .boolean()
            .default(true)
            .describe("Split gateways that both join and fork into separate gateways"),
          fixFakeJoins: z
            .boolean()
            .default(true)
            .describe("Insert join gateways before non-gateway elements with multiple incoming flows"),
          fixConditionalFlows: z
            .boolean()
            .default(true)
            .describe("Designate default flows on exclusive gateways"),
          fixFlowLabels: z
            .boolean()
            .default(true)
            .describe("Add labels to gateway outgoing flows from condition expressions"),
          normalizeIds: z
            .boolean()
            .default(true)
            .describe("Rename element IDs to readable, consistent names"),
          sortElements: z
            .boolean()
            .default(true)
            .describe("Sort elements logically"),
          autoLayout: z
            .boolean()
            .default(true)
            .describe("Generate BPMNDI diagram layout"),
        })
        .default({
          removeSuperflousGateways: true,
          removeDuplicateFlows: true,
          removeOrphanedFlows: true,
          removeDisconnected: true,
          fixImplicitSplits: true,
          fixGatewayJoinFork: true,
          fixFakeJoins: true,
          fixConditionalFlows: true,
          fixFlowLabels: true,
          normalizeIds: true,
          sortElements: true,
          autoLayout: true,
        })
        .describe("Which refactoring passes to apply (all enabled by default)"),
      outputPath: z
        .string()
        .optional()
        .describe("Optional file path to write the refactored BPMN XML"),
    },
    async ({ source, sourceType, fixes, outputPath }) => {
      try {
        let xml: string;
        if (sourceType === "file") {
          xml = await fs.readFile(source, "utf-8");
        } else {
          xml = source;
        }

        const { rootElement } = await parseBpmn(xml);
        const definitions = rootElement as BpmnDefinitions;
        const processes = getAllProcesses(definitions);

        if (processes.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: No processes found in the BPMN document",
              },
            ],
            isError: true,
          };
        }

        const allChanges: string[] = [];
        const idCounters: Record<string, number> = {};

        for (const process of processes) {
          const procLabel = process.name || process.id || "unknown";

          // 1. Remove orphaned flows first
          if (fixes.removeOrphanedFlows) {
            allChanges.push(
              ...removeOrphanedFlows(process).map((c) => `[${procLabel}] ${c}`)
            );
          }

          // 2. Remove duplicate flows
          if (fixes.removeDuplicateFlows) {
            allChanges.push(
              ...removeDuplicateFlows(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 3. Remove superfluous gateways
          if (fixes.removeSuperflousGateways) {
            allChanges.push(
              ...removeSuperflousGateways(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 4. Fix implicit splits
          if (fixes.fixImplicitSplits) {
            allChanges.push(
              ...fixImplicitSplits(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 5. Fix gateway join-fork
          if (fixes.fixGatewayJoinFork) {
            allChanges.push(
              ...fixGatewayJoinFork(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 5b. Fix fake joins
          if (fixes.fixFakeJoins) {
            allChanges.push(
              ...fixFakeJoins(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 6. Fix conditional flows (default flow)
          if (fixes.fixConditionalFlows) {
            allChanges.push(
              ...fixConditionalFlows(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 7. Fix missing flow labels
          if (fixes.fixFlowLabels) {
            allChanges.push(
              ...fixMissingFlowLabels(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 8. Remove disconnected elements (after other structural fixes)
          if (fixes.removeDisconnected) {
            allChanges.push(
              ...removeDisconnectedElements(process).map(
                (c) => `[${procLabel}] ${c}`
              )
            );
          }

          // 9. Normalize IDs
          if (fixes.normalizeIds) {
            const oldProcId = process.id;
            const { changes } = normalizeIds(process, idCounters);
            idCounters["Process"] = (idCounters["Process"] || 0) + 1;
            process.id = `Process_${String(idCounters["Process"]).padStart(4, "0")}`;
            allChanges.push(
              ...changes.map(
                (c) => `[${procLabel}] ${c} (process '${oldProcId}' -> '${process.id}')`
              )
            );
          }

          // 10. Sort elements
          if (fixes.sortElements) {
            sortFlowElements(process);
            allChanges.push(`[${procLabel}] Sorted elements logically`);
          }
        }

        // 11. Auto-layout
        let outputXml: string;
        if (fixes.autoLayout) {
          definitions.diagrams = [];
          const intermediateXml = await serializeBpmn(definitions, {
            format: true,
          });

          try {
            outputXml = await applyAutoLayout(intermediateXml);
            allChanges.push("Generated auto-layout with horizontal happy path");
          } catch {
            outputXml = intermediateXml;
            allChanges.push(
              "Auto-layout skipped (topology not supported) — XML is valid but needs manual layout"
            );
          }
        } else {
          outputXml = await serializeBpmn(definitions, { format: true });
        }

        if (outputPath) {
          await fs.writeFile(outputPath, outputXml, "utf-8");
          allChanges.push(`Written to: ${outputPath}`);
        }

        const lines: string[] = [];
        lines.push("BPMN REFACTORING REPORT");
        lines.push("=".repeat(50));
        lines.push(`Processes: ${processes.length}`);
        lines.push(`Changes applied: ${allChanges.length}`);
        lines.push("-".repeat(50));
        for (const change of allChanges) {
          lines.push(`  - ${change}`);
        }
        lines.push("=".repeat(50));

        return {
          content: [
            {
              type: "text" as const,
              text: `${lines.join("\n")}\n\n${outputXml}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error refactoring BPMN: ${error.message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
