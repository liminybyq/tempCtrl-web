export const MAGIC = 0x5aa5;
export const VERSION = 2;
export const WRITE_DATA_MAX = 240;

export function inspectImage(image, target) {
  const data = new DataView(image.buffer, image.byteOffset, image.length);
  if (image.length <= 524 || image.length > target.max || image.length % 4) {
    throw new Error("固件长度无效");
  }
  const stack = data.getUint32(0, true);
  const reset = data.getUint32(4, true);
  if (stack <= 0x20000000 || stack > 0x2000c000 || stack % 8 ||
      !(reset & 1) || reset < target.base + 524 || reset >= target.base + image.length) {
    throw new Error("APP 向量表无效，请勿选择出厂合并文件");
  }
  const model = data.getUint32(512, true);
  const hardware = data.getUint32(516, true);
  const version = data.getUint32(520, true);
  if (model !== target.model || hardware !== target.hardware || !version) {
    throw new Error("固件型号、硬件版本不匹配或缺少版本信息");
  }
  return { model, hardware, version };
}

export function checkApplication(bytes, expected) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length !== 24 || !expected.uid.every((b, i) => b === bytes[12 + i])) {
    throw new Error("应用设备 UID 不匹配");
  }
  if (data.getUint32(0, true) !== expected.model ||
      data.getUint32(4, true) !== expected.hardware ||
      data.getUint32(8, true) !== expected.version) {
    throw new Error("运行中的应用型号或版本不匹配");
  }
}

export const Command = Object.freeze({
  enter: 0x01,
  getInfo: 0x02,
  begin: 0x03,
  erase: 0x04,
  write: 0x05,
  verify: 0x06,
  commit: 0x07,
  goApp: 0x08,
  abort: 0x09,
  appInfo: 0x20,
  status: 0x21,
  getSettings: 0x22,
  setSettings: 0x23,
  defaults: 0x24,
  fault: 0x25,
  boot: 0x26,
  getScreen: 0x27,
  setScreen: 0x28,
  screenDefaults: 0x29,
  getProfile: 0x2a,
  setProfile: 0x2b,
  getCycle: 0x2c,
  setCycle: 0x2d,
  getHeatConfig: 0x2e,
  setHeatConfig: 0x2f,
  heatConfigDefaults: 0x30,
  getTempLimits: 0x31,
  setTempLimits: 0x32,
  tempLimitsDefaults: 0x33,
});

export function encodeProfile(points) {
  if (points.length < 2 || points.length > 16 || points[0].time !== 0)
    throw new Error("曲线需要 2～16 个点，首点时间为 0");
  const bytes = [];
  let last = -1;
  for (const { time, temp } of points) {
    if (!Number.isInteger(time) || time <= last || time > 86400)
      throw new Error("时间必须是递增的整数秒，最长 86400 秒");
    if (!Number.isInteger(temp) || temp < 25 || temp > 75)
      throw new Error("温度必须是 25～75 °C 的整数");
    const value = time * 64 + temp - 25;
    bytes.push(value & 255, (value >> 8) & 255, value >> 16);
    last = time;
  }
  return new Uint8Array(bytes);
}

export function decodeProfile(bytes) {
  if (bytes.length % 3) throw new Error("曲线长度错误");
  const points = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const value = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
    points.push({ time: value >> 6, temp: 25 + (value & 63) });
  }
  encodeProfile(points);
  return points;
}

function u16Payload(values) {
  const bytes = [];
  for (const value of values) writeU16(bytes, value);
  return new Uint8Array(bytes);
}

function readU16s(bytes, count) {
  if (bytes.length !== count * 2) throw new Error("参数长度错误");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return Array.from({ length: count }, (_, i) => view.getUint16(i * 2, true));
}

export function encodeSettings(values) {
  const [target, mask, watts, duty, ms] = values;
  if (values.length !== 5 || !values.every(Number.isInteger) || target < 25 || target > 75 ||
      ![1, 3, 5, 7].includes(mask) || watts < 1 || watts > 100 || duty < 1 || duty > 99 ||
      ms < 10 || ms > 2000 || ms % 10) throw new Error("温控参数超出允许范围");
  return u16Payload(values);
}

export function decodeSettings(bytes) {
  const values = readU16s(bytes, 5);
  encodeSettings(values);
  return values;
}

export function encodeHeatConfig(values) {
  const [lag, forecast, maxDuty] = values;
  if (values.length !== 3 || !values.every(Number.isInteger) || lag < 2 || lag > 30 ||
      forecast < 2 || forecast > 30 || maxDuty < 20 || maxDuty > 100)
    throw new Error("高级温控参数超出允许范围");
  return u16Payload(values);
}

export function decodeHeatConfig(bytes) {
  const values = readU16s(bytes, 3);
  encodeHeatConfig(values);
  return values;
}

export function encodeTempLimits(values) {
  const [low, high, cutoff] = values;
  if (values.length !== 3 || !values.every(Number.isInteger) || low < 25 || high > 75 || low > high ||
      cutoff > 80 || cutoff < high + 5)
    throw new Error("设温范围须在 25～75 °C 内；软件过温阈值须比设温上限至少高 5 °C，且不超过 80 °C");
  return u16Payload(values);
}

export function decodeTempLimits(bytes) {
  const values = readU16s(bytes, 3);
  encodeTempLimits(values);
  return values;
}

export function encodeCycle(values) {
  const [wave, low, high, period, , rise, hold, fall, pct] = values;
  if (values.length !== 9 || !values.every(v => Number.isInteger(v) && v >= 0 && v <= 65535) ||
      wave > 3 || !period || pct < 1 || pct > 99) throw new Error("循环参数超出允许范围");
  if (low < 25 || low >= high || high > 75) throw new Error("最低温须低于最高温，范围 25～75 °C");
  if (wave === 2 && (!rise || !hold || !fall || rise + hold + fall > period))
    throw new Error("升温、保高温、降温均须至少 1 秒，合计不能超过周期");
  return u16Payload(values);
}

export function decodeCycle(bytes) {
  const values = readU16s(bytes, 9);
  encodeCycle(values);
  return values;
}

export function encodeScreen(values) {
  const [seconds, active, idle, language] = values;
  if (values.length !== 4 || ![0, 1].includes(language) || !values.every(Number.isInteger) || seconds < 0 || seconds > 3600 ||
      active < 1 || active > 1000 || idle < 0 || idle > active) throw new Error("屏幕参数超出允许范围");
  return u16Payload(values);
}

export function decodeScreen(bytes) {
  const values = readU16s(bytes, 4);
  encodeScreen(values);
  return values;
}

export function decodeStatus(bytes) {
  if (bytes.length !== 31) throw new Error("状态长度错误");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = i => view.getUint16(i, true);
  const temp = i => {
    const dc = view.getInt16(i, true);
    if (dc === -32768) return null;
    if (dc === -32767) return "开路";
    if (dc === -32766) return "短路";
    return dc / 10;
  };
  const states = ["待机", "缓起", "加热", "PD 未就绪", "供电不足", "ADC 异常",
    "探头开路", "探头短路", "过温保护", "过流保护", "存储异常", "屏幕异常"];
  if (!states[bytes[0]]) throw new Error("未知温控状态");
  const mode = (bytes[3] >> 4) & 3;
  const holding = Boolean(bytes[3] & 64);
  if (mode > 2 || (holding && mode !== 1)) throw new Error("未知温控模式");
  const heat = ["待机", "学习中", "预测控制", "保守控制"][bytes[28]];
  const predicted = temp(26);
  if (!heat || !bytes[29] || (bytes[28] === 2 ? typeof predicted !== "number" : predicted !== null))
    throw new Error("预测状态无效");
  const adc = Boolean(bytes[3] & 1);
  const voltage = adc ? u16(16) / 1000 : null;
  const current = adc ? u16(20) / 1000 : null;
  return {
    state: bytes[0] === 2 && !bytes[4] ? "保温" : states[bytes[0]],
    fault: bytes[0] >= 3, channel: bytes[1], mask: bytes[2], flags: bytes[3], mode, holding,
    duty: bytes[4], high: bytes[5], target: u16(6), maximum: temp(8),
    sensors: [temp(10), temp(12), temp(14)], voltage, current,
    available: (bytes[3] & 7) === 7 && u16(18) ? voltage * u16(18) / 1000 : null,
    output: adc ? voltage * current : null, peak: adc ? u16(22) / 1000 : null,
    pd: Boolean(bytes[24] & 8), dirty: Boolean(bytes[25]),
    heat, predicted, forecastSeconds: bytes[29], pdDutyLimit: bytes[30],
  };
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU16(bytes, value) {
  bytes.push(value & 0xff, (value >>> 8) & 0xff);
}

function writeU32(bytes, value) {
  bytes.push(
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  );
}

export function makeFrame(command, sequence, payload = new Uint8Array()) {
  const bytes = [];
  writeU16(bytes, MAGIC);
  bytes.push(VERSION, command);
  writeU16(bytes, sequence);
  writeU16(bytes, payload.length);
  bytes.push(...payload);
  writeU32(bytes, crc32(new Uint8Array(bytes)));
  return new Uint8Array(bytes);
}

export function parseFrame(stream) {
  for (;;) {
    let magicIndex = -1;
    for (let index = 0; index + 1 < stream.length; index += 1) {
      if (stream[index] === 0xa5 && stream[index + 1] === 0x5a) {
        magicIndex = index;
        break;
      }
    }
    if (magicIndex < 0) {
      if (stream.length > 64) {
        stream = stream.slice(-2);
      }
      return { stream, response: null };
    }
    if (magicIndex > 0) {
      stream = stream.slice(magicIndex);
    }
    if (stream.length < 12) {
      return { stream, response: null };
    }

    const length = stream[6] | (stream[7] << 8);
    if (length > 252) {
      stream = stream.slice(1);
      continue;
    }
    const frameLength = 8 + length + 4;
    if (stream.length < frameLength) {
      return { stream, response: null };
    }
    const frame = stream.slice(0, frameLength);
    stream = stream.slice(frameLength);
    const expected =
      frame[frameLength - 4] |
      (frame[frameLength - 3] << 8) |
      (frame[frameLength - 2] << 16) |
      (frame[frameLength - 1] << 24);
    if ((crc32(frame.slice(0, -4)) >>> 0) !== (expected >>> 0)) {
      continue;
    }
    if (frame[2] !== VERSION || length < 1) {
      continue;
    }
    return {
      stream,
      response: {
        command: frame[3],
        sequence: frame[4] | (frame[5] << 8),
        status: frame[8],
        payload: frame.slice(9, 8 + length),
      },
    };
  }
}

export function u32Payload(...values) {
  const bytes = [];
  for (const value of values) {
    writeU32(bytes, value >>> 0);
  }
  return new Uint8Array(bytes);
}
