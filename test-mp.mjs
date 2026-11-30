import { writeFile } from "fs/promises";
import { chromium } from "playwright";
import path from "path";
import { spawn } from "child_process";

const rawXml = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Defs_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:collaboration id="Collab_1">
    <bpmn:participant id="Pool_Customer" name="Customer" processRef="Proc_Customer" />
    <bpmn:participant id="Pool_Sales" name="Sales" processRef="Proc_Sales" />
    <bpmn:participant id="Pool_Warehouse" name="Warehouse" processRef="Proc_Warehouse" />
    <bpmn:participant id="Pool_Finance" name="Finance" processRef="Proc_Finance" />
    <bpmn:participant id="Pool_Shipping" name="Shipping" processRef="Proc_Shipping" />
    <bpmn:messageFlow id="MF1" name="Order" sourceRef="c_place" targetRef="s_start" />
    <bpmn:messageFlow id="MF2" name="Confirmation" sourceRef="s_confirm" targetRef="c_conf" />
    <bpmn:messageFlow id="MF3" name="Pick List" sourceRef="s_forward" targetRef="w_start" />
    <bpmn:messageFlow id="MF4" name="Invoice Request" sourceRef="s_inv" targetRef="f_start" />
    <bpmn:messageFlow id="MF5" name="Invoice" sourceRef="f_send" targetRef="c_inv" />
    <bpmn:messageFlow id="MF6" name="Payment" sourceRef="c_pay" targetRef="f_pay" />
    <bpmn:messageFlow id="MF7" name="Ready" sourceRef="w_notify" targetRef="sh_start" />
    <bpmn:messageFlow id="MF8" name="Tracking" sourceRef="sh_track" targetRef="c_track" />
    <bpmn:messageFlow id="MF9" name="Delivered" sourceRef="sh_deliver" targetRef="c_deliv" />
  </bpmn:collaboration>
  <bpmn:process id="Proc_Customer" name="Customer">
    <bpmn:startEvent id="c_start" name="Need Product" />
    <bpmn:task id="c_browse" name="Browse Catalog" />
    <bpmn:task id="c_place" name="Place Order" />
    <bpmn:intermediateCatchEvent id="c_conf" name="Get Confirmation" />
    <bpmn:intermediateCatchEvent id="c_inv" name="Get Invoice" />
    <bpmn:task id="c_pay" name="Make Payment" />
    <bpmn:intermediateCatchEvent id="c_track" name="Get Tracking" />
    <bpmn:intermediateCatchEvent id="c_deliv" name="Get Delivery" />
    <bpmn:task id="c_inspect" name="Inspect Goods" />
    <bpmn:endEvent id="c_end" name="Complete" />
    <bpmn:sequenceFlow id="cf1" sourceRef="c_start" targetRef="c_browse" />
    <bpmn:sequenceFlow id="cf2" sourceRef="c_browse" targetRef="c_place" />
    <bpmn:sequenceFlow id="cf3" sourceRef="c_place" targetRef="c_conf" />
    <bpmn:sequenceFlow id="cf4" sourceRef="c_conf" targetRef="c_inv" />
    <bpmn:sequenceFlow id="cf5" sourceRef="c_inv" targetRef="c_pay" />
    <bpmn:sequenceFlow id="cf6" sourceRef="c_pay" targetRef="c_track" />
    <bpmn:sequenceFlow id="cf7" sourceRef="c_track" targetRef="c_deliv" />
    <bpmn:sequenceFlow id="cf8" sourceRef="c_deliv" targetRef="c_inspect" />
    <bpmn:sequenceFlow id="cf9" sourceRef="c_inspect" targetRef="c_end" />
  </bpmn:process>
  <bpmn:process id="Proc_Sales" name="Sales">
    <bpmn:startEvent id="s_start" name="Order In" />
    <bpmn:task id="s_validate" name="Validate Order" />
    <bpmn:exclusiveGateway id="s_gw" name="Valid?" />
    <bpmn:task id="s_stock" name="Check Stock" />
    <bpmn:task id="s_confirm" name="Confirm Order" />
    <bpmn:task id="s_forward" name="Send to Warehouse" />
    <bpmn:task id="s_inv" name="Request Invoice" />
    <bpmn:endEvent id="s_end" name="Done" />
    <bpmn:endEvent id="s_rej" name="Rejected" />
    <bpmn:sequenceFlow id="sf1" sourceRef="s_start" targetRef="s_validate" />
    <bpmn:sequenceFlow id="sf2" sourceRef="s_validate" targetRef="s_gw" />
    <bpmn:sequenceFlow id="sf3" name="Yes" sourceRef="s_gw" targetRef="s_stock" />
    <bpmn:sequenceFlow id="sf3b" name="No" sourceRef="s_gw" targetRef="s_rej" />
    <bpmn:sequenceFlow id="sf4" sourceRef="s_stock" targetRef="s_confirm" />
    <bpmn:sequenceFlow id="sf5" sourceRef="s_confirm" targetRef="s_forward" />
    <bpmn:sequenceFlow id="sf6" sourceRef="s_forward" targetRef="s_inv" />
    <bpmn:sequenceFlow id="sf7" sourceRef="s_inv" targetRef="s_end" />
  </bpmn:process>
  <bpmn:process id="Proc_Warehouse" name="Warehouse">
    <bpmn:startEvent id="w_start" name="Pick Request" />
    <bpmn:task id="w_pick" name="Pick Items" />
    <bpmn:task id="w_pack" name="Pack Items" />
    <bpmn:task id="w_qc" name="Quality Check" />
    <bpmn:task id="w_notify" name="Notify Ready" />
    <bpmn:endEvent id="w_end" name="Done" />
    <bpmn:sequenceFlow id="wf1" sourceRef="w_start" targetRef="w_pick" />
    <bpmn:sequenceFlow id="wf2" sourceRef="w_pick" targetRef="w_pack" />
    <bpmn:sequenceFlow id="wf3" sourceRef="w_pack" targetRef="w_qc" />
    <bpmn:sequenceFlow id="wf4" sourceRef="w_qc" targetRef="w_notify" />
    <bpmn:sequenceFlow id="wf5" sourceRef="w_notify" targetRef="w_end" />
  </bpmn:process>
  <bpmn:process id="Proc_Finance" name="Finance">
    <bpmn:startEvent id="f_start" name="Invoice Request" />
    <bpmn:task id="f_gen" name="Generate Invoice" />
    <bpmn:task id="f_send" name="Send Invoice" />
    <bpmn:intermediateCatchEvent id="f_pay" name="Receive Payment" />
    <bpmn:task id="f_reconcile" name="Reconcile Payment" />
    <bpmn:endEvent id="f_end" name="Settled" />
    <bpmn:sequenceFlow id="ff1" sourceRef="f_start" targetRef="f_gen" />
    <bpmn:sequenceFlow id="ff2" sourceRef="f_gen" targetRef="f_send" />
    <bpmn:sequenceFlow id="ff3" sourceRef="f_send" targetRef="f_pay" />
    <bpmn:sequenceFlow id="ff4" sourceRef="f_pay" targetRef="f_reconcile" />
    <bpmn:sequenceFlow id="ff5" sourceRef="f_reconcile" targetRef="f_end" />
  </bpmn:process>
  <bpmn:process id="Proc_Shipping" name="Shipping">
    <bpmn:startEvent id="sh_start" name="Ready to Ship" />
    <bpmn:task id="sh_carrier" name="Assign Carrier" />
    <bpmn:task id="sh_track" name="Send Tracking" />
    <bpmn:task id="sh_dispatch" name="Dispatch Package" />
    <bpmn:task id="sh_deliver" name="Confirm Delivery" />
    <bpmn:endEvent id="sh_end" name="Delivered" />
    <bpmn:sequenceFlow id="shf1" sourceRef="sh_start" targetRef="sh_carrier" />
    <bpmn:sequenceFlow id="shf2" sourceRef="sh_carrier" targetRef="sh_track" />
    <bpmn:sequenceFlow id="shf3" sourceRef="sh_track" targetRef="sh_dispatch" />
    <bpmn:sequenceFlow id="shf4" sourceRef="sh_dispatch" targetRef="sh_deliver" />
    <bpmn:sequenceFlow id="shf5" sourceRef="sh_deliver" targetRef="sh_end" />
  </bpmn:process>
</bpmn:definitions>`;

const { applyAutoLayout } = await import("./dist/bpmn-utils.js");
const layoutXml = await applyAutoLayout(rawXml);
await writeFile("multipool.bpmn", layoutXml);

const escaped = layoutXml.replace(/`/g, '\\`').replace(/\$/g, '\\$');
const html = `<!DOCTYPE html>
<html><head><style>body{margin:0;background:#fff}#canvas{width:100%;height:100vh}</style>
<link rel="stylesheet" href="https://unpkg.com/bpmn-js@18.6.1/dist/assets/diagram-js.css">
<link rel="stylesheet" href="https://unpkg.com/bpmn-js@18.6.1/dist/assets/bpmn-js.css">
<link rel="stylesheet" href="https://unpkg.com/bpmn-js@18.6.1/dist/assets/bpmn-font/css/bpmn-embedded.css">
</head><body><div id="canvas"></div>
<script src="https://unpkg.com/bpmn-js@18.6.1/dist/bpmn-navigated-viewer.production.min.js"></script>
<script>const viewer=new BpmnJS({container:'#canvas'});
viewer.importXML(\`${escaped}\`).then(()=>{viewer.get('canvas').zoom('fit-viewport')});</script>
</body></html>`;
await writeFile("multipool-view.html", html);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 2400, height: 1400 } });
await page.goto("file://" + path.resolve("multipool-view.html"));
await page.waitForTimeout(5000);
await page.screenshot({ path: "multipool-shot.png" });
await browser.close();

// Benchmark
const server = spawn("node", ["dist/index.js"], { stdio: ["pipe", "pipe", "pipe"] });
let mid = 0, buf = "";
const pend = new Map();
function send(m, p) { return new Promise(r => { const id = ++mid; pend.set(id, r); server.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method:m, params:p })+"\n"); }); }
server.stdout.on("data", d => { buf += d.toString(); const ls = buf.split("\n"); buf = ls.pop(); for (const l of ls) { if (!l.trim()) continue; try { const m2 = JSON.parse(l); if (m2.id && pend.has(m2.id)) { pend.get(m2.id)(m2.result); pend.delete(m2.id); } } catch {} } });
server.stderr.on("data", () => {});
await send("initialize", { protocolVersion:"2024-11-05", capabilities:{}, clientInfo:{name:"t",version:"1"} });
const br = await send("tools/call", { name:"bpmn_benchmark", arguments:{source:layoutXml,sourceType:"xml"} });
console.log(br.content[0].text.split("\n\n")[0]);
server.kill();
process.exit(0);
