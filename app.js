import {
  Command, VERSION, WRITE_DATA_MAX, checkApplication, inspectImage, crc32,
  makeFrame, parseFrame, u32Payload, encodeSettings, decodeSettings, encodeScreen, decodeScreen, decodeStatus,
} from "./protocol.js";
import { clearMonitor, showStatus } from "./monitor.js";

const VID = 0x28e9, APP = 0x018c, BOOT = 0x018b;
const $ = id => document.getElementById(id);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const uidText = uid => Array.from(uid, b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
const fields = ["targetTemp", "minW", "startPct", "startMs"].map($);
const screenFields = ["idleSeconds", "activePct", "idlePct"].map($);
let device, app, target, expectedUid, pending;
let busy = false, polling, settingsReady = false, screenReady = false;
let sequence = crypto.getRandomValues(new Uint16Array(1))[0];

function message(text, error = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", error);
}

function log(text) {
  $("log").textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
  $("log").scrollTop = $("log").scrollHeight;
}

function setProgress(value) {
  $("progress").value = value;
  $("progressText").textContent = `${Math.round(value)}%`;
}

function controls() {
  $("connectApp").hidden = Boolean(device);
  $("connectApp").disabled = busy;
  $("disconnect").hidden = !device;
  $("disconnect").disabled = busy;
  $("readConfig").disabled = busy || !app;
  $("fields").disabled = busy || !app || !settingsReady;
  const hasScreen = app?.version >= 6;
  $("readScreen").disabled = busy || !hasScreen;
  $("screenFields").disabled = busy || !hasScreen || !screenReady;
  $("screenVersion").textContent = hasScreen ? "请关闭加热后单独保存，不改变温控参数。" :
    "小屏背光设置需要 APP V6 或更高版本。";
  $("enterBoot").disabled = busy || !app;
  $("connectBoot").disabled = busy || Boolean(device) || Boolean(pending);
  $("upgrade").disabled = busy || !target;
  $("confirmApp").disabled = busy || !pending;
  $("connection").textContent = app ? `应用 · V${app.version}` : target ? "Bootloader" : "未连接";
  $("identity").textContent = app || target ? `UID ${uidText((app || target).uid)}` : "";
}

function forgetDevice() {
  device = app = target = null;
  settingsReady = screenReady = false;
  $("deviceInfo").textContent = "";
  $("config").reset();
  $("screenConfig").reset();
  showScreenSettings();
  clearMonitor();
  controls();
}

async function closeDevice() {
  const old = device;
  forgetDevice();
  if (old?.opened) {
    try { await old.close(); }
    catch (error) { log(`关闭 USB：${error.message}`); }
  }
}

async function run(operation) {
  if (busy) return;
  busy = true;
  controls();
  try {
    if (polling) await polling;
    await operation();
  } catch (error) {
    message(error.message, true);
    log(error.message);
  } finally {
    busy = false;
    controls();
  }
}

async function timeout(operation, ms) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("USB 通信超时，请重新连接")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function transact(command, payload = new Uint8Array(), timeoutMs = 5000) {
  const usb = device;
  if (!usb?.opened) throw new Error("WebUSB 未连接");
  const seq = sequence++ & 0xffff;
  const request = makeFrame(command, seq, payload);
  try {
    const out = await timeout(usb.transferOut(4, request), timeoutMs);
    if (out.status !== "ok" || out.bytesWritten !== request.length) throw new Error("USB 发送不完整");
    const deadline = performance.now() + timeoutMs;
    let stream = new Uint8Array();
    while (performance.now() < deadline) {
      const { status, data } = await timeout(usb.transferIn(4, 64), deadline - performance.now());
      if (status !== "ok" || !data?.byteLength) throw new Error("USB 接收失败");
      const joined = new Uint8Array(stream.length + data.byteLength);
      joined.set(stream);
      joined.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), stream.length);
      const parsed = parseFrame(joined);
      stream = parsed.stream;
      const reply = parsed.response;
      if (!reply || reply.command !== command || reply.sequence !== seq) continue;
      if (reply.status) {
        const reasons = { 1: "CRC 错误", 2: "长度错误", 3: "设备未就绪", 4: "参数超出范围",
          5: "Flash 写入或校验失败", 6: "版本不兼容", 7: "镜像校验失败", 8: "请关闭加热并等待按键判定结束", 255: "不支持的命令" };
        const error = new Error(reasons[reply.status] ?? `设备错误 ${reply.status}`);
        error.deviceStatus = reply.status;
        throw error;
      }
      return reply.payload;
    }
    throw new Error("未收到匹配的命令响应");
  } catch (error) {
    // Closing the handle also cancels any outstanding transfer after a timeout.
    if (!error.deviceStatus && device === usb) await closeDevice();
    throw error;
  }
}

function select(pid) {
  if (!navigator.usb) throw new Error("请在安全上下文中使用支持 WebUSB 的 Chrome 或 Edge");
  return navigator.usb.requestDevice({ filters: [{ vendorId: VID, productId: pid }] });
}

async function attach(usb) {
  device = usb;
  try {
    await usb.open();
    if (usb.configuration?.configurationValue !== 1) await usb.selectConfiguration(1);
    await usb.claimInterface(0);
    const isApp = usb.productId === APP;
    const info = await transact(isApp ? Command.appInfo : Command.getInfo);
    if (info.length !== (isApp ? 24 : 39) || (!isApp && info[18] !== VERSION)) {
      throw new Error("设备信息或协议版本不匹配");
    }
    const view = new DataView(info.buffer, info.byteOffset, info.length);
    const u32 = offset => view.getUint32(offset, true);
    const uid = info.slice(-12);
    if (expectedUid && uidText(uid) !== uidText(expectedUid)) throw new Error("设备 UID 不匹配，请选择原设备");
    if (isApp) {
      if (pending) checkApplication(info, pending);
      app = { uid, version: u32(8) };
      expectedUid = null;
      if (pending) {
        setProgress(100);
        pending = null;
        log(`升级成功，已确认同一设备运行 V${app.version}`);
        message(`升级成功 · 已确认 V${app.version}`);
      } else {
        message(`应用已连接 · 硬件版本 ${u32(4)}`);
      }
    } else {
      target = { uid, base: u32(4), max: u32(8), model: u32(19), hardware: u32(23) };
      $("deviceInfo").textContent = `硬件版本 ${target.hardware} · 应用分区 ${target.max / 1024} KiB · 协议 V${VERSION}`;
      message("Bootloader 已连接，设备信息已核对");
      setProgress(0);
    }
  } catch (error) {
    await closeDevice();
    throw error;
  }
  if (app) {
    await poll();
    if (app) await readSettings();
    if (app?.version >= 6) await readScreen();
  }
}

async function waitFor(pid) {
  const name = pid === APP ? "应用" : "Bootloader";
  message(`等待 ${name} 重新枚举…`);
  for (let i = 0; i < 20; i++) {
    await delay(250);
    const found = (await navigator.usb.getDevices()).filter(d => d.vendorId === VID && d.productId === pid);
    if (found.length > 1) break;
    if (found.length === 1) return attach(found[0]);
  }
  throw new Error(`请手动选择并授权${name}设备`);
}

async function readSettings() {
  const bytes = await transact(Command.getSettings);
  const [temp, mask, watts, duty, ms] = decodeSettings(bytes);
  [temp, watts, duty, ms].forEach((value, i) => { fields[i].value = value; });
  $("ntc2").checked = Boolean(mask & 2);
  $("ntc3").checked = Boolean(mask & 4);
  settingsReady = true;
  return bytes;
}

function showScreenSettings() {
  const [seconds, active, idle] = screenFields.map(input => input.valueAsNumber);
  $("activeValue").textContent = `${active}%`;
  $("idleValue").textContent = `${idle}%`;
  const error = idle > active ? "锁屏亮度不能高于正常亮度" : "";
  $("idlePct").setCustomValidity(error);
  const invalidTime = !Number.isInteger(seconds) || seconds < 0 || seconds > 3600;
  $("screenSummary").classList.toggle("error", Boolean(error) || invalidTime);
  $("screenSummary").textContent = error || (invalidTime ? "请输入 0～3600 秒的整数" :
    !seconds ? "保持常亮，不自动锁屏" : !idle ? `无操作 ${seconds} 秒后息屏` :
      `无操作 ${seconds} 秒后亮度降至 ${idle}%`);
}

async function readScreen() {
  screenReady = false;
  const bytes = await transact(Command.getScreen);
  decodeScreen(bytes).forEach((value, i) => { screenFields[i].value = value; });
  showScreenSettings();
  screenReady = true;
  return bytes;
}

async function writeAndVerify(command, data, decode, read) {
  const reply = await transact(command, data);
  decode(reply);
  if (data && !data.every((v, i) => v === reply[i])) throw new Error("参数保存应答不匹配");
  const actual = await read();
  if (!reply.every((v, i) => v === actual[i])) throw new Error("回读校验失败，请重新读取参数");
}

async function saveSettings(reset) {
  const [temp, watts, duty, ms] = fields.map(input => input.valueAsNumber);
  const mask = 1 | ($("ntc2").checked ? 2 : 0) | ($("ntc3").checked ? 4 : 0);
  const data = reset ? undefined : encodeSettings([temp, mask, watts, duty, ms]);
  await writeAndVerify(reset ? Command.defaults : Command.setSettings, data, decodeSettings, readSettings);
  message(reset ? "已恢复温控默认值并回读确认" : "已保存并回读确认");
}

async function saveScreen(reset) {
  const data = reset ? undefined : encodeScreen(screenFields.map(input => input.valueAsNumber));
  await writeAndVerify(reset ? Command.screenDefaults : Command.setScreen, data, decodeScreen, readScreen);
  message(reset ? "已恢复屏幕默认值并回读确认" : "已保存屏幕设置并回读确认");
}

async function enterBootloader() {
  expectedUid = app.uid;
  await transact(Command.boot);
  await closeDevice();
  await waitFor(BOOT);
}

async function upgradeFirmware() {
  const file = $("firmware").files[0];
  if (!file || !file.size || file.size > target.max) throw new Error("请选择有效的应用 BIN 文件");
  const image = new Uint8Array((file.size + 3) & ~3);
  image.fill(0xff);
  image.set(new Uint8Array(await file.arrayBuffer()));
  const identity = inspectImage(image, target);
  const crc = crc32(image);
  message("正在写入，请勿断电");
  setProgress(0);
  try {
    await transact(Command.enter);
    await transact(Command.begin, u32Payload(image.length, crc, identity.model, identity.hardware, identity.version));
    await transact(Command.erase, undefined, 15000);
    for (let offset = 0; offset < image.length; offset += WRITE_DATA_MAX) {
      const chunk = image.subarray(offset, offset + WRITE_DATA_MAX);
      const packet = new Uint8Array(6 + chunk.length);
      const view = new DataView(packet.buffer);
      view.setUint32(0, offset, true);
      view.setUint16(4, chunk.length, true);
      packet.set(chunk, 6);
      await transact(Command.write, packet);
      setProgress(90 * (offset + chunk.length) / image.length);
    }
    await transact(Command.verify);
    setProgress(95);
    await transact(Command.commit);
    setProgress(98);
    pending = { ...identity, uid: target.uid };
    expectedUid = target.uid;
    log(`已提交 V${identity.version} · ${image.length} bytes · CRC32 0x${crc.toString(16)}`);
    try {
      await transact(Command.goApp, undefined, 1500);
    } catch (error) {
      if (error.deviceStatus) {
        pending = null;
        throw error;
      }
      log(`复位命令未确认：${error.message}`);
    }
  } catch (error) {
    if (error.deviceStatus) {
      try { await transact(Command.abort); }
      catch (abortError) { log(`取消升级失败：${abortError.message}`); }
    }
    throw error;
  } finally {
    await closeDevice();
  }
  await waitFor(APP);
}

async function poll() {
  try {
    const status = decodeStatus(await transact(Command.status, undefined, 1500));
    if (app) showStatus(status);
  } catch (error) {
    if (!error.deviceStatus) await closeDevice();
    message(`监控异常：${error.message}`, true);
  }
}

setInterval(() => {
  if (!busy && !polling && app && !document.hidden) {
    polling = poll().finally(() => { polling = null; });
  }
}, 200);

navigator.usb?.addEventListener("disconnect", event => {
  if (device !== event.device) return;
  forgetDevice();
  message("USB 设备已断开");
});
for (const button of document.querySelectorAll("[data-tab]")) {
  button.onclick = () => {
    for (const tab of document.querySelectorAll("[data-tab]")) {
      tab.setAttribute("aria-pressed", String(tab === button));
      $(tab.dataset.tab).hidden = tab !== button;
    }
  };
}
$("connectApp").onclick = $("confirmApp").onclick = () => run(async () => attach(await select(APP)));
$("connectBoot").onclick = () => run(async () => attach(await select(BOOT)));
$("enterBoot").onclick = () => run(enterBootloader);
$("disconnect").onclick = () => run(async () => {
  await closeDevice();
  expectedUid = null;
  message("已断开 WebUSB，设备独立运行");
});
$("readConfig").onclick = () => run(async () => {
  await readSettings();
  message("已读取当前参数");
});
$("config").onsubmit = event => {
  event.preventDefault();
  run(() => saveSettings(false));
};
$("defaults").onclick = () => {
  if (confirm("将覆盖当前温控参数并仅启用 NTC 1，确定恢复温控默认值？")) run(() => saveSettings(true));
};
$("screenConfig").oninput = showScreenSettings;
$("readScreen").onclick = () => run(async () => {
  await readScreen();
  message("已读取屏幕设置");
});
$("screenConfig").onsubmit = event => {
  event.preventDefault();
  run(() => saveScreen(false));
};
$("screenDefaults").onclick = () => {
  if (confirm("仅恢复屏幕设置，不改变温控参数。确定恢复？")) run(() => saveScreen(true));
};
$("upgrade").onclick = () => run(upgradeFirmware);
showScreenSettings();
controls();
