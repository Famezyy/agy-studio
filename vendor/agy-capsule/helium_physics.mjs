// Dedicated Helium Superfluidity & Solar-D3 Buoyant Corona Canvas 2D renderer.
// Pure ES module: zero node:* imports, zero DOM side-effects on import.

function defaultClamp01(v) {
  var n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function defaultHash1(n) {
  var s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function wrapPos(v, span) {
  return ((v % span) + span) % span;
}

function rgba(col, a) {
  return 'rgba(' + col[0] + ',' + col[1] + ',' + col[2] + ',' + a.toFixed(3) + ')';
}

export function paintHeliumSlider(ctx, p, variant, w, h, flow, clock, energy, helpers) {
  if (!ctx || !p || w <= 0 || h <= 0) return;
  var hlp = helpers || {};
  var clamp01 = typeof hlp.clamp01 === 'function' ? hlp.clamp01 : defaultClamp01;
  var hash1 = typeof hlp.hash1 === 'function' ? hlp.hash1 : defaultHash1;
  var e = clamp01(energy);
  var i, s, x, y, px, py, vis, pass, rad, col;

  if (ctx.save) ctx.save();
  ctx.globalCompositeOperation = 'screen';

  if (variant === 0) {
    // 1. Solar-D3 spectral corona caustics (667.8 nm peach-coral & 587.6 nm champagne-gold)
    if (ctx.createRadialGradient) {
      for (i = 0; i < 3; i += 1) {
        var bx = wrapPos(flow * (28 + i * 9) + i * w * 0.34, w + 96) - 48;
        var by = h * (0.42 + 0.22 * Math.sin(clock * 0.95 + i * 2.1));
        var bCol = i % 2 === 0 ? p.sec : p.core;
        rad = ctx.createRadialGradient(bx, by, 0, bx, by, h * (1.08 + 0.36 * e));
        rad.addColorStop(0, rgba(bCol, 0.14 + 0.18 * e));
        rad.addColorStop(0.55, rgba(p.core, 0.06 + 0.08 * e));
        rad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = rad;
        ctx.fillRect(0, 0, w, h);
      }
    }

    // 2. Zero-viscosity laminar superfluid streamlines (silky, phase-locked harmonics)
    for (s = 0; s < 2; s += 1) {
      var ph = flow * (2.25 + s * 0.45) + s * 1.4;
      var amp = h * (0.12 + 0.09 * e);
      var auraCol = s === 0 ? p.sec : p.core;
      for (pass = 0; pass < 2; pass += 1) {
        ctx.beginPath();
        for (x = 0; x <= w; x += 4) {
          y = h * (0.46 + s * 0.08) + Math.sin(x * 0.036 - ph) * amp + Math.sin(x * 0.072 - ph * 1.2 + s * 1.4) * (amp * 0.28);
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.lineWidth = pass === 0 ? (2.3 + 1.3 * e) : (0.95 + 0.32 * e);
        ctx.strokeStyle = pass === 0 ? rgba(auraCol, 0.13 + 0.15 * e) : rgba(p.glow, 0.28 + 0.36 * e);
        ctx.stroke();
      }
    }

    // 3. Buoyant rising helium quanta & quantized circulation vortex crescent arcs
    var visQ = 5 + e * 9;
    var spanX = w + 24;
    for (i = 0; i < 14; i += 1) {
      vis = clamp01(visQ - i);
      if (vis <= 0.01) continue;
      px = wrapPos(flow * (34 + hash1(i + 5) * 30) + hash1(i + 17) * spanX, spanX) - 12;
      var cyc = wrapPos(clock * (0.26 + hash1(i + 29) * 0.20) + hash1(i + 41), 1);
      var lift = cyc - 0.055 * Math.sin(cyc * Math.PI * 2);
      py = h * (0.86 - 0.72 * lift) + Math.sin(clock * 2.1 + i * 1.7) * (h * 0.045);
      var fade = vis * (0.35 + 0.65 * Math.sin(cyc * Math.PI));
      var rCore = 0.85 + hash1(i + 53) * 0.85;
      if (ctx.arc) {
        ctx.fillStyle = rgba(i % 2 === 0 ? p.sec : p.core, (0.16 + 0.20 * e) * fade);
        ctx.beginPath(); ctx.arc(px, py, rCore * 2.15, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = rgba(p.glow, (0.42 + 0.40 * e) * fade);
        ctx.beginPath(); ctx.arc(px, py, rCore, 0, Math.PI * 2); ctx.fill();
        if (e > 0.22 && i < 6) {
          var vr = rCore * 2.4 + 1.35 + 0.7 * e;
          var spinDir = i % 2 === 0 ? 1 : -1;
          var spinAng = clock * (2.4 + 4.4 * e) * spinDir + i * 1.25;
          var vCol = i % 2 === 0 ? p.glow : p.sec;
          ctx.lineWidth = 0.85 + 0.25 * e;
          ctx.strokeStyle = rgba(vCol, (0.26 + 0.36 * e) * fade);
          ctx.beginPath(); ctx.arc(px, py, vr, spinAng, spinAng + Math.PI * 1.15); ctx.stroke();
        }
      }
    }
  } else if (variant === 1) {
    // Superfluid standing-wave silk ribbons (3 phase-coherent strands + crest shimmer quanta)
    var ribCols = [p.sec, p.core, p.glow];
    for (s = 0; s < 3; s += 1) {
      var phR = flow * (2.1 + s * 0.38) + s * 1.05;
      var ampR = h * (0.13 + 0.08 * e) * (1 - s * 0.12);
      col = ribCols[s];
      for (pass = 0; pass < 2; pass += 1) {
        ctx.beginPath();
        for (x = 0; x <= w; x += 4) {
          var stand = 0.65 + 0.35 * Math.cos(x * 0.024 + clock * 1.15 + s * 1.2);
          y = h * (0.44 + s * 0.06) + Math.sin(x * 0.04 - phR) * ampR * stand;
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.lineWidth = pass === 0 ? (2.1 + 1.1 * e) : (0.85 + 0.3 * e);
        ctx.strokeStyle = pass === 0 ? rgba(col, 0.12 + 0.14 * e) : rgba(p.glow, (s === 2 ? 0.30 : 0.20) + 0.30 * e);
        ctx.stroke();
      }
    }
    if (ctx.arc) {
      var visR = 4 + e * 6;
      for (i = 0; i < 10; i += 1) {
        vis = clamp01(visR - i);
        if (vis <= 0.01) continue;
        px = wrapPos(flow * (38 + hash1(i + 7) * 26) + hash1(i + 19) * (w + 16), w + 16) - 8;
        py = h * 0.48 + Math.sin(px * 0.04 - flow * 2.1) * (h * (0.14 + 0.08 * e)) - 1.2;
        ctx.fillStyle = rgba(p.glow, (0.30 + 0.42 * e) * vis);
        ctx.beginPath(); ctx.arc(px, py, 0.8 + hash1(i + 37) * 0.85, 0, Math.PI * 2); ctx.fill();
      }
    }
  } else {
    // Solar chromosphere buoyant quanta (4 peach-gold radial halos + 18 rising curved trails)
    if (ctx.createRadialGradient) {
      for (i = 0; i < 4; i += 1) {
        var hcx = wrapPos(flow * (24 + i * 8) + i * w * 0.27, w + 96) - 48;
        var hcy = h * (0.42 + 0.24 * Math.sin(clock * 1.05 + i * 1.7));
        col = i % 2 === 0 ? p.sec : p.core;
        rad = ctx.createRadialGradient(hcx, hcy, 0, hcx, hcy, h * (1.0 + 0.35 * e));
        rad.addColorStop(0, rgba(col, 0.13 + 0.19 * e));
        rad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = rad;
        ctx.fillRect(0, 0, w, h);
      }
    }
    var visN = 6 + e * 12;
    ctx.lineCap = 'round';
    for (i = 0; i < 18; i += 1) {
      vis = clamp01(visN - i);
      if (vis <= 0.01) continue;
      px = wrapPos(flow * (36 + hash1(i + 3) * 34) + hash1(i + 23) * (w + 30), w + 30) - 15;
      var nCyc = wrapPos(clock * (0.24 + hash1(i + 31) * 0.18) + hash1(i + 47), 1);
      py = h * (0.86 - 0.70 * nCyc) + Math.sin(clock * 1.9 + i) * 1.1;
      var tailX = 6 + hash1(i + 61) * 11 * (0.45 + 0.6 * e);
      var tailY = 2.4 + hash1(i + 71) * 4.2 * (0.45 + 0.55 * e);
      var nFade = vis * (0.35 + 0.65 * Math.sin(nCyc * Math.PI));
      var tCol = i % 3 === 0 ? p.sec : p.glow;
      if (ctx.createLinearGradient) {
        var lg = ctx.createLinearGradient(px - tailX, py + tailY, px, py);
        lg.addColorStop(0, 'rgba(255,255,255,0)');
        lg.addColorStop(1, rgba(tCol, (0.28 + 0.38 * e) * nFade));
        ctx.strokeStyle = lg;
      } else {
        ctx.strokeStyle = rgba(tCol, (0.28 + 0.38 * e) * nFade);
      }
      ctx.lineWidth = 0.95 + hash1(i + 83) * 0.75;
      ctx.beginPath(); ctx.moveTo(px - tailX, py + tailY); ctx.lineTo(px, py); ctx.stroke();
      if (ctx.arc) {
        ctx.fillStyle = rgba(p.glow, (0.40 + 0.42 * e) * nFade);
        ctx.beginPath(); ctx.arc(px, py, 0.75 + hash1(i + 97) * 0.7, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  if (ctx.restore) ctx.restore();
}

export function paintHeliumChamber3D(ctx, opts) {
  if (!ctx || !opts) return;
  var inset = opts.inset, fullL = opts.fullL, cy = opts.cy, cylR = opts.cylR;
  var oPhase = Number(opts.oPhase) || 0, clock = Number(opts.clock) || 0;
  var clamp01 = typeof opts.clamp01 === 'function' ? opts.clamp01 : defaultClamp01;
  var energy = clamp01(opts.energy), bgRev = clamp01(opts.bgRev);
  var primaryPal = opts.primaryPal, execPal = opts.execPal || primaryPal;
  var mixRgb = opts.mixRgb;
  if (!primaryPal || !(fullL > 0) || bgRev <= 0.005) return;

  var i, s, pass, u;
  var drawVortexArc = function (rx, radX, radY, tilt, startA, endA, col, alpha, lw) {
    ctx.beginPath();
    if (ctx.ellipse) {
      ctx.ellipse(rx, cy, radX, radY, tilt, startA, endA);
    } else if (ctx.arc) {
      ctx.arc(rx, cy, Math.max(1.4, (radX + radY) * 0.36), startA, endA);
    } else {
      return;
    }
    ctx.lineWidth = lw;
    ctx.strokeStyle = rgba(col, alpha);
    ctx.stroke();
  };

  // Back halves of 6 precessing quantized superfluid vortex rings
  ctx.globalCompositeOperation = 'source-over';
  for (i = 0; i < 6; i += 1) {
    u = wrapPos(oPhase * 0.30 + i / 6, 1);
    var env = Math.sin(u * Math.PI);
    var rx = inset + u * fullL;
    var radX = (2.2 + 1.1 * energy) * (0.76 + 0.24 * env);
    var radY = cylR * (0.58 + 0.28 * env);
    var tilt = Math.sin(clock * 1.45 + i * 1.05) * 0.28;
    var backCol = mixRgb(primaryPal.sec, execPal.glow, u * 0.65);
    drawVortexArc(rx, radX, radY, tilt, Math.PI * 0.5, Math.PI * 1.5, backCol, env * bgRev * (0.14 + 0.18 * energy), 0.85);
  }

  // Twin frictionless laminar superfluid filaments threading through vortex centers
  ctx.globalCompositeOperation = 'screen';
  for (s = 0; s < 2; s += 1) {
    var fCol = s === 0 ? primaryPal.sec : primaryPal.core;
    for (pass = 0; pass < 2; pass += 1) {
      ctx.beginPath();
      for (i = 0; i <= 24; i += 1) {
        u = i / 24;
        var fx = inset + u * fullL;
        var wave = Math.sin(u * Math.PI * 3.5 - oPhase * (2.4 + s * 0.45) + s * Math.PI) * cylR * (0.26 + 0.14 * energy);
        var fy = cy + wave * Math.sin(u * Math.PI);
        if (i === 0) ctx.moveTo(fx, fy); else ctx.lineTo(fx, fy);
      }
      ctx.lineWidth = pass === 0 ? (2.0 + 1.0 * energy) : (0.85 + 0.25 * energy);
      ctx.strokeStyle = pass === 0
        ? rgba(fCol, (0.15 + 0.16 * energy) * bgRev)
        : rgba(primaryPal.glow, (0.32 + 0.38 * energy) * bgRev);
      ctx.stroke();
    }
  }

  // Front luminous halves of the 6 precessing vortex rings
  for (i = 0; i < 6; i += 1) {
    u = wrapPos(oPhase * 0.30 + i / 6, 1);
    var fEnv = Math.sin(u * Math.PI);
    var frx = inset + u * fullL;
    var fRadX = (2.2 + 1.1 * energy) * (0.76 + 0.24 * fEnv);
    var fRadY = cylR * (0.58 + 0.28 * fEnv);
    var fTilt = Math.sin(clock * 1.45 + i * 1.05) * 0.28;
    var frontCol = mixRgb(i % 2 === 0 ? primaryPal.sec : primaryPal.glow, execPal.glow, u);
    drawVortexArc(frx, fRadX, fRadY, fTilt, -Math.PI * 0.5, Math.PI * 0.5, frontCol, fEnv * bgRev * (0.28 + 0.36 * energy), 1.25);
  }
}
