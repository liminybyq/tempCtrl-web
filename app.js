import {
  Command, VERSION, WRITE_DATA_MAX, checkApplication, inspectImage, crc32,
  makeFrame, parseFrame, u32Payload, encodeSettings, decodeSettings, encodeScreen, decodeScreen, decodeStatus,
  encodeProfile, decodeProfile, encodeCycle, decodeCycle, encodeHeatConfig, decodeHeatConfig,
  encodeTempLimits, decodeTempLimits,
} from "./protocol.js";
import { clearMonitor, showStatus } from "./monitor.js";

const VID = 0x28e9, APP = 0x018c, BOOT = 0x018b;
const MIN_APP_VERSION = 12;
const $ = id => document.getElementById(id);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const uidText = uid => Array.from(uid, b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
const fields = ["targetTemp", "minW", "startPct", "startMs"].map($);
const screenFields = ["idleSeconds", "activePermille", "idlePermille", "language"].map($);
const limitFields = ["targetLow", "targetHigh", "overtempLimit"].map($);
const heatFields = ["heatLag", "heatForecast", "heatMaxDuty"].map($);
const cycleFields = ["wave", "lowTemp", "highTemp", "period", "cycles", "rise", "hold", "fall", "pulsePct"].map($);
let savedCycle;
let device, app, target, expectedUid, pending;
let busy = false, polling, settingsReady = false, screenReady = false, heatReady = false, limitsReady = false;
let points = [], drag, plot;
const chart = $("profileChart");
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
  $("fields").disabled = busy || !app || !settingsReady || !limitsReady;
  $("readTempLimits").disabled = busy || !app;
  $("limitFields").disabled = busy || !app || !limitsReady;
  $("readProfile").disabled = busy || !app;
  $("profileFields").hidden = !app || !points.length;
  $("profileFields").disabled = busy || $("profileFields").hidden;
  $("readCycle").disabled = busy || !app;
  $("cycleFields").disabled = busy || !app || !savedCycle;
  $("readScreen").disabled = busy || !app;
  $("screenFields").disabled = busy || !app || !screenReady;
  $("readHeatConfig").disabled = busy || !app;
  $("heatFields").disabled = busy || !app || !heatReady;
  $("enterBoot").disabled = busy || !app;
  $("connectBoot").disabled = busy || Boolean(device) || Boolean(pending);
  $("upgrade").disabled = busy || !target;
  $("confirmApp").disabled = busy || !pending;
  $("connection").textContent = app ? `应用 · V${app.version}` : target ? "Bootloader" : "未连接";
  $("identity").textContent = app || target ? `UID ${uidText((app || target).uid)}` : "";
}

function forgetDevice() {
  device = app = target = null;
  settingsReady = screenReady = heatReady = limitsReady = false;
  points = [];
  drag = plot = null;
  $("points").replaceChildren();
  $("mode").textContent = "设定温度";
  $("deviceInfo").textContent = "";
  $("config").reset();
  $("tempLimits").reset();
  $("screenConfig").reset();
  $("heatConfig").reset();
  savedCycle = null;
  $("cycleConfig").reset();
  showWave();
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
      if (u32(8) < MIN_APP_VERSION)
        throw new Error(`需要 APP V${MIN_APP_VERSION} 或更新版本，请按住旋钮复位后连接 Bootloader 升级`);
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
    if (app) await readTempLimits();
    if (app) await readHeatConfig();
    if (app) await readScreen();
    if (app) await readProfile();
    if (app) await readCycle();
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
  $("activeValue").textContent = `${active}‰`;
  $("idleValue").textContent = `${idle}‰`;
  const error = idle > active ? "锁屏亮度不能高于正常亮度" : "";
  $("idlePermille").setCustomValidity(error);
  const invalidTime = !Number.isInteger(seconds) || seconds < 0 || seconds > 3600;
  $("screenSummary").classList.toggle("error", Boolean(error) || invalidTime);
  $("screenSummary").textContent = error || (invalidTime ? "请输入 0～3600 秒的整数" :
    !seconds ? "保持常亮，不自动锁屏" : !idle ? `无操作 ${seconds} 秒后息屏` :
      `无操作 ${seconds} 秒后亮度降至 ${idle}‰`);
}

async function readScreen() {
  screenReady = false;
  const bytes = await transact(Command.getScreen);
  decodeScreen(bytes).forEach((value, i) => { screenFields[i].value = value; });
  showScreenSettings();
  screenReady = true;
  return bytes;
}

async function readHeatConfig() {
  heatReady = false;
  const bytes = await transact(Command.getHeatConfig);
  decodeHeatConfig(bytes).forEach((value, i) => { heatFields[i].value = value; });
  heatReady = true;
  return bytes;
}

async function readTempLimits() {
  limitsReady = false;
  const bytes = await transact(Command.getTempLimits);
  const values = decodeTempLimits(bytes);
  values.forEach((value, i) => { limitFields[i].value = value; });
  [fields[0].min, fields[0].max] = values;
  limitsReady = true;
  return bytes;
}

async function writeAndVerify(command, data, decode, read) {
  const reply = await transact(command, data);
  decode(reply);
  if (data && (data.length !== reply.length || !data.every((v, i) => v === reply[i])))
    throw new Error("参数保存应答不匹配");
  const actual = await read();
  if (reply.length !== actual.length || !reply.every((v, i) => v === actual[i]))
    throw new Error("回读校验失败，请重新读取参数");
}

async function readProfile() {
  const bytes = await transact(Command.getProfile);
  points = decodeProfile(bytes);
  renderPoints();
  return bytes;
}

function renderPoints() {
  drag = null;
  $("points").replaceChildren(...points.map((point, i) => {
    const row = document.createElement("div");
    row.className = "point";
    row.append(String(i + 1));
    for (const key of ["time", "temp"]) {
      const input = document.createElement("input");
      const time = key === "time";
      input.type = "number";
      input.required = true;
      input.min = time ? 0 : 25;
      input.max = time ? 86400 : 75;
      input.readOnly = time && !i;
      input.value = point[key];
      input.setAttribute("aria-label", `点 ${i + 1} ${time ? "时间（秒）" : "温度（°C）"}`);
      input.oninput = () => {
        point[key] = input.valueAsNumber;
        drawProfile();
      };
      row.append(input);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "quiet";
    remove.textContent = "删除";
    remove.disabled = !i || points.length <= 2;
    remove.onclick = () => {
      points.splice(i, 1);
      renderPoints();
    };
    row.append(remove);
    return row;
  }));
  drawProfile();
}

function drawProfile() {
  if (!points.length) return;
  const summary = $("profileSummary");
  const w = chart.clientWidth, h = chart.clientHeight, scale = devicePixelRatio;
  chart.width = Math.round(w * scale);
  chart.height = Math.round(h * scale);
  plot = null;
  let error = "";
  try { encodeProfile(points); }
  catch (e) { error = e.message; }
  const end = points.at(-1).time;
  summary.textContent = error || `${points.length}/16 点 · ${end} 秒`;
  summary.classList.toggle("error", Boolean(error));
  $("saveProfile").disabled = Boolean(error);
  $("addPoint").disabled = Boolean(error) || points.length >= 16;
  if (error || !w || !h) return;
  const max = drag?.max ?? Math.min(86400, Math.ceil(end * 1.15));
  const left = 38, top = 18, width = w - left - 24, height = h - top - 34;
  const x = time => left + time * width / max;
  const y = temp => top + (75 - temp) * height / 50;
  plot = { left, top, width, height, max, x, y };
  const ctx = chart.getContext("2d");
  ctx.scale(scale, scale);
  ctx.font = "12px system-ui";
  ctx.fillStyle = "#576f72";
  ctx.strokeStyle = "#dce9e5";
  for (let temp = 25; temp <= 75; temp += 10) {
    ctx.fillText(`${temp}°`, 8, y(temp) + 4);
    ctx.beginPath();
    ctx.moveTo(left, y(temp));
    ctx.lineTo(x(max), y(temp));
    ctx.stroke();
  }
  ctx.textAlign = "center";
  const ticks = Math.min(max, w < 400 ? 2 : 4);
  for (let i = 0; i <= ticks; i++) {
    const time = Math.round(max * i / ticks);
    ctx.fillText(`${time}s`, x(time), h - 10);
  }
  ctx.strokeStyle = "#087968";
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (const p of points) ctx.lineTo(x(p.time), y(p.temp));
  ctx.stroke();
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(x(end), y(points.at(-1).temp));
  ctx.lineTo(x(max), y(points.at(-1).temp));
  ctx.stroke();
  ctx.setLineDash([]);
  points.forEach((p, i) => {
    ctx.fillStyle = drag?.i === i ? "#f5ac43" : "white";
    ctx.beginPath();
    ctx.arc(x(p.time), y(p.temp), 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });
  if (drag) {
    const p = points[drag.i];
    summary.textContent = `点 ${drag.i + 1} · ${p.time} 秒 · ${p.temp} °C`;
  }
}

new ResizeObserver(drawProfile).observe(chart);
chart.onpointerdown = e => {
  if (!plot || drag || $("profileFields").disabled || e.button !== 0) return;
  const distances = points.map(p => Math.hypot(plot.x(p.time) - e.offsetX, plot.y(p.temp) - e.offsetY));
  const nearest = Math.min(...distances);
  if (nearest > 18) return;
  drag = { i: distances.indexOf(nearest), max: plot.max, id: e.pointerId };
  chart.setPointerCapture(e.pointerId);
  drawProfile();
};
chart.onpointermove = e => {
  if (drag?.id !== e.pointerId || !plot || $("profileFields").disabled) return;
  const { i } = drag;
  const p = points[i];
  const time = Math.round((e.offsetX - plot.left) * plot.max / plot.width);
  const upper = i + 1 < points.length ? points[i + 1].time - 1 : plot.max;
  if (i) p.time = Math.max(points[i - 1].time + 1, Math.min(time, upper));
  p.temp = Math.max(25, Math.min(75, Math.round(75 - (e.offsetY - plot.top) * 50 / plot.height)));
  const row = $("points").children[i];
  row.children[0].value = p.time;
  row.children[1].value = p.temp;
  drawProfile();
};
chart.onlostpointercapture = () => {
  drag = null;
  drawProfile();
};
$("addPoint").onclick = () => {
  const last = points.at(-1);
  if (last.time < 86400) points.push({ time: Math.min(86400, last.time + 60), temp: last.temp });
  else {
    const gaps = points.map((p, i) => i ? p.time - points[i - 1].time : 0);
    const i = gaps.indexOf(Math.max(...gaps));
    const a = points[i - 1], b = points[i];
    points.splice(i, 0, { time: Math.floor((a.time + b.time) / 2), temp: Math.round((a.temp + b.temp) / 2) });
  }
  renderPoints();
};
$("readProfile").onclick = () => run(async () => {
  await readProfile();
  message("已读取温度曲线");
});
$("profileConfig").onsubmit = event => {
  event.preventDefault();
  run(async () => {
    await writeAndVerify(Command.setProfile, encodeProfile(points), decodeProfile, readProfile);
    message("已保存曲线并回读确认");
  });
};

function showWave() {
  const wave = Number($("wave").value);
  for (const field of cycleFields.slice(5)) {
    field.disabled = wave !== (field.id === "pulsePct" ? 3 : 2);
    field.parentElement.hidden = field.disabled;
  }
  $("waveHint").textContent = [
    "从最低温平滑升至最高温，再平滑回落。",
    "前半周期匀速升温，后半周期匀速降温。",
    "升温、保高温、降温时间之和不能超过周期，剩余时间保持低温。",
    "每周期先保持高温，再切换到低温。占比指高温时间，不是加热功率。",
  ][wave];
}

async function readCycle() {
  savedCycle = null;
  const bytes = await transact(Command.getCycle);
  savedCycle = decodeCycle(bytes);
  savedCycle.forEach((value, i) => { cycleFields[i].value = value; });
  showWave();
  return bytes;
}

$("wave").onchange = showWave;
$("readCycle").onclick = () => run(async () => {
  await readCycle();
  message("已读取循环参数");
});
$("cycleConfig").onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const data = encodeCycle(cycleFields.map((field, i) => field.disabled ? savedCycle[i] : Number(field.value)));
    await writeAndVerify(Command.setCycle, data, decodeCycle, readCycle);
    message("已保存循环参数并回读确认");
  });
};

async function saveSettings(reset) {
  const [temp, watts, duty, ms] = fields.map(input => input.valueAsNumber);
  const mask = 1 | ($("ntc2").checked ? 2 : 0) | ($("ntc3").checked ? 4 : 0);
  const data = reset ? undefined : encodeSettings([temp, mask, watts, duty, ms]);
  await writeAndVerify(reset ? Command.defaults : Command.setSettings, data, decodeSettings, readSettings);
  message(reset ? "已恢复温控默认值并回读确认" : "已保存并回读确认");
}

async function saveScreen(reset) {
  const data = reset ? undefined : encodeScreen(screenFields.map(input => Number(input.value)));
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
  if (identity.version < MIN_APP_VERSION) throw new Error(`请选择 APP V${MIN_APP_VERSION} 或更新版本的固件`);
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
    if (app) {
      $("mode").textContent = status.holding ? "曲线 · 末温保持" : ["恒温目标", "曲线目标", "循环目标"][status.mode];
      showStatus(status);
    }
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
async function saveTempLimits(reset) {
  const data = reset ? undefined : encodeTempLimits(limitFields.map(input => input.valueAsNumber));
  await writeAndVerify(reset ? Command.tempLimitsDefaults : Command.setTempLimits, data, decodeTempLimits, readTempLimits);
  await readSettings();
  message(reset ? "已恢复温度范围默认值并回读确认" : "已保存温度范围和过温阈值并回读确认");
}
$("readTempLimits").onclick = () => run(async () => {
  await readTempLimits();
  await readSettings();
  message("已读取温度范围和过温阈值");
});
$("tempLimits").onsubmit = event => {
  event.preventDefault();
  run(() => saveTempLimits(false));
};
$("limitDefaults").onclick = () => {
  if (confirm("恢复设温范围至 25～75 °C、软件过温阈值至 80 °C？")) run(() => saveTempLimits(true));
};
$("readHeatConfig").onclick = () => run(async () => {
  await readHeatConfig();
  message("已读取高级温控参数");
});
async function saveHeatConfig(reset) {
  const data = reset ? undefined : encodeHeatConfig(heatFields.map(input => input.valueAsNumber));
  await writeAndVerify(reset ? Command.heatConfigDefaults : Command.setHeatConfig, data, decodeHeatConfig, readHeatConfig);
  message(reset ? "已恢复高级温控默认值并回读确认" : "已保存高级温控参数并回读确认");
}
$("heatConfig").onsubmit = event => {
  event.preventDefault();
  run(() => saveHeatConfig(false));
};
$("heatDefaults").onclick = () => {
  if (confirm("仅恢复高级温控参数，不改变目标温度或屏幕设置。确定恢复？")) run(() => saveHeatConfig(true));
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
showWave();
showScreenSettings();
controls();
