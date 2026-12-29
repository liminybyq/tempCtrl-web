const $ = id => document.getElementById(id);
const chart = $("chart");
const predictionChart = $("predictionChart");
const series = [];
const colors = Array.from(document.querySelectorAll(".sensors div"), el => getComputedStyle(el).borderLeftColor);
const forecastColors = ["actual", "target", "predicted", "power"].map(name =>
  getComputedStyle(document.querySelector(`.trace.${name}`)).color);
const number = (value, places = 1) => value == null ? "--" : value.toFixed(places);

function drawChart(canvas, values, palette, powerAxis = false) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const scale = devicePixelRatio;
  if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const samples = series.flatMap(point => values(point).slice(0, 3)).filter(Number.isFinite);
  const lower = Math.floor(Math.min(20, ...samples) / 10) * 10;
  const upper = Math.ceil(Math.max(80, ...samples) / 10) * 10;
  const maxWatts = powerAxis ? Math.ceil(Math.max(20, ...series.map(point => point.output ?? 0)) / 20) * 20 : 0;
  const y = t => 16 + (upper - t) * (h - 48) / (upper - lower);
  const yWatts = watts => 16 + (1 - watts / maxWatts) * (h - 48);
  const x = seconds => 36 + (60 - seconds) / 60 * (w - (powerAxis ? 64 : 52));
  ctx.font = "12px system-ui";
  ctx.fillStyle = "#68827f";
  ctx.strokeStyle = "#e0eae9";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const t = lower + i * (upper - lower) / 4;
    ctx.fillText(String(t), 0, y(t) + 4);
    if (powerAxis) ctx.fillText(String(maxWatts * i / 4), x(0) + 4, y(t) + 4);
    ctx.beginPath();
    ctx.moveTo(x(60), y(t));
    ctx.lineTo(x(0), y(t));
    ctx.stroke();
    ctx.fillText(i ? `-${i * 15}s` : "现在", x(i * 15) - 12, h - 9);
  }
  if (!series.length) return;
  const now = series.at(-1).time;
  palette.forEach((color, index) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(powerAxis && index === 2 ? [5, 3] : []);
    ctx.beginPath();
    let last;
    for (const point of series) {
      const t = values(point)[index];
      if (!Number.isFinite(t)) {
        last = undefined;
        continue;
      }
      const px = x((now - point.time) / 1000);
      const py = index === 3 ? yWatts(t) : y(t);
      if (last === undefined || point.time - last > 1000) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
      last = point.time;
    }
    ctx.stroke();
  });
}

function draw() {
  drawChart(chart, s => s.sensors, colors);
  drawChart(predictionChart, s => [s.maximum, s.target, s.predicted, s.output], forecastColors, true);
}

export function clearMonitor() {
  series.length = 0;
  showStatus(null);
}

export function showStatus(s) {
  $("state").textContent = s ? `${s.channel ? `NTC ${s.channel} ` : ""}${s.state}` : "等待连接";
  $("state").classList.toggle("error", Boolean(s?.fault));
  $("maximum").textContent = number(s?.maximum);
  $("setpoint").textContent = s?.target ?? "--";
  $("heatModel").textContent = s?.heat ?? "预测控制";
  $("forecast").textContent = s ? `${s.forecastSeconds} 秒后 ${number(s.predicted)} °C` : "-- °C";
  $("dirty").textContent = s?.dirty ? "保存中" : "";
  $("source").textContent = s?.pd ? "PD" : "";
  $("voltage").textContent = `${number(s?.voltage, 2)} V`;
  $("available").textContent = `${number(s?.available)} W`;
  $("current").textContent = `${number(s?.current, 2)} A`;
  $("output").textContent = `${number(s?.output)} W`;
  $("duty").textContent = `${s?.duty ?? "--"}%`;
  $("pdDutyLimit").hidden = !s || s.pdDutyLimit >= 100;
  $("pdDutyLimit").textContent = s ? `PD 供电限幅 ${s.pdDutyLimit}%` : "";
  $("meter").value = s?.duty ?? 0;
  $("high").textContent = `PMOS ${s?.high ?? "--"}%`;
  $("peak").textContent = `峰值电流 ${number(s?.peak, 2)} A`;
  for (let i = 0; i < 3; i++) {
    const t = s?.sensors[i];
    $(`sensor${i + 1}`).textContent = typeof t === "number" ? `${number(t)} °C` :
      s && !(s.mask & (1 << i)) ? "已屏蔽" : t ?? "--";
  }
  if (s) {
    const time = performance.now();
    series.push({ ...s, time });
    while (series[0].time < time - 60000) series.shift();
  }
  draw();
}

const resize = new ResizeObserver(draw);
resize.observe(chart);
resize.observe(predictionChart);
