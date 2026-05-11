const { useRef, useState, useEffect, useCallback } = React;

// ── Simulation constants ───────────────────────────────────────────────────
const CANVAS_W = 540;
const CANVAS_H = 540;
const CENTER_X = CANVAS_W / 2;
const CENTER_Y = CANVAS_H / 2;
const STEP_SIZE  = 4;                     // pixels per walk step
const GRID_W     = CANVAS_W / STEP_SIZE; // 135 grid columns
const GRID_H     = CANVAS_H / STEP_SIZE; // 135 grid rows
const MAX_PARTICLES       = 800;
const REPRODUCTION_CHANCE = 0.003;
const BRUSH_RADIUS        = 1;            // grid cells for barrier brush

// ── Particle color: young=blue, old=orange-red ─────────────────────────────
function particleColor(steps, alpha = 1) {
  const t = Math.min(steps / 300, 1);
  const r = Math.round(31  + t * (239 - 31));
  const g = Math.round(111 + t * (68  - 111));
  const b = Math.round(235 + t * (68  - 235));
  return `rgba(${r},${g},${b},${alpha})`;
}

// ── Advance one particle step with optional X drift and barrier checking ───
// biasX in [-1,1]: positive = rightward drift
function nextStep(x, y, biasX, barrier) {
  const pR = Math.max(0.02, Math.min(0.94, 0.25 + biasX * 0.25));
  const pL = Math.max(0.02, Math.min(0.94, 0.25 - biasX * 0.25));
  const pV = (1 - pR - pL) / 2;

  const weights = [pV, pV, pL, pR];
  const dxs = [0, 0, -STEP_SIZE, STEP_SIZE];
  const dys = [-STEP_SIZE, STEP_SIZE, 0, 0];

  const rand = Math.random();
  let cum = 0, primary = 3;
  for (let i = 0; i < 4; i++) {
    cum += weights[i];
    if (rand <= cum) { primary = i; break; }
  }

  // Try primary direction, fall back to others (opposite first = wall bounce)
  const order = [primary, (primary + 2) % 4, (primary + 1) % 4, (primary + 3) % 4];
  for (const d of order) {
    const nx = x + dxs[d];
    const ny = y + dys[d];
    const gx = Math.floor(nx / STEP_SIZE);
    const gy = Math.floor(ny / STEP_SIZE);
    if (gx >= 0 && gx < GRID_W && gy >= 0 && gy < GRID_H && !barrier[gy * GRID_W + gx]) {
      return [nx, ny];
    }
  }
  return [x, y]; // fully enclosed — stay put
}

// ── Heatmap color scale: sparse=dark-blue, dense=white-hot ────────────────
function heatColor(t) {
  const r = Math.round(t < 0.5 ? 0           : (t - 0.5) * 2 * 255);
  const g = Math.round(t < 0.5 ? t * 2 * 180 : 180 + (t - 0.5) * 2 * 75);
  const b = Math.round(t < 0.5 ? 180         : 180 * (1 - (t - 0.5) * 2));
  const a = 0.18 + t * 0.65;
  return `rgba(${r},${g},${b},${a})`;
}

// ── App ────────────────────────────────────────────────────────────────────
function App() {
  const canvasRef = useRef(null);

  // Core simulation data in refs — readable by RAF loop without stale closures
  const particlesRef = useRef([]);
  const stepsRef     = useRef(0);
  const runningRef   = useRef(false);
  const rafRef       = useRef(null);
  const lastTickRef  = useRef(0);

  // Persistent grids
  const heatmapRef = useRef(new Float32Array(GRID_W * GRID_H));
  const heatMaxRef = useRef(0);
  const barrierRef = useRef(new Uint8Array(GRID_W * GRID_H));

  const isDrawingRef = useRef(false);

  // ── UI state ──────────────────────────────────────────────────────────────
  const [running,      setRunning]      = useState(false);
  const [stats,        setStats]        = useState({ count: 0, steps: 0, avg: '0.0', max: '0.0' });
  const [numParticles, setNumParticles] = useState(100);
  const [speed,        setSpeed]        = useState(30);
  const [stepsPerTick, setStepsPerTick] = useState(1);
  const [driftX,       setDriftX]       = useState(0);
  const [reproduction, setReproduction] = useState(false);
  const [canvasMode,   setCanvasMode]   = useState('normal');
  const [showHeatmap,  setShowHeatmap]  = useState(false);
  const [showGaussian, setShowGaussian] = useState(false);

  // Mirror state into refs for the animation loop
  const speedRef        = useRef(speed);
  const stepsPerTickRef = useRef(stepsPerTick);
  const driftXRef       = useRef(driftX);
  const reproductionRef = useRef(reproduction);
  const numParticlesRef = useRef(numParticles);
  const canvasModeRef   = useRef(canvasMode);
  const showHeatmapRef  = useRef(showHeatmap);
  const showGaussianRef = useRef(showGaussian);

  useEffect(() => { speedRef.current       = speed;        }, [speed]);
  useEffect(() => { stepsPerTickRef.current = stepsPerTick; }, [stepsPerTick]);
  useEffect(() => { driftXRef.current       = driftX;       }, [driftX]);
  useEffect(() => { reproductionRef.current = reproduction; }, [reproduction]);
  useEffect(() => { numParticlesRef.current = numParticles; }, [numParticles]);
  useEffect(() => { canvasModeRef.current   = canvasMode;   }, [canvasMode]);
  useEffect(() => { showHeatmapRef.current  = showHeatmap;  }, [showHeatmap]);
  useEffect(() => { showGaussianRef.current = showGaussian; }, [showGaussian]);

  // ── Initialize particles at center, reset heatmap ────────────────────────
  const initParticles = useCallback((n) => {
    particlesRef.current = Array.from({ length: n }, () => ({
      x: CENTER_X, y: CENTER_Y, steps: 0
    }));
    stepsRef.current = 0;
    heatmapRef.current = new Float32Array(GRID_W * GRID_H);
    heatMaxRef.current = 0;
  }, []);

  // ── Draw one frame ────────────────────────────────────────────────────────
  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    // Partial fade creates motion trail
    ctx.fillStyle = 'rgba(1,4,9,0.38)';
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // Heatmap: color each cell by sqrt-normalized visit frequency
    if (showHeatmapRef.current && heatMaxRef.current > 0) {
      const heat = heatmapRef.current;
      const maxV = heatMaxRef.current;
      for (let gy = 0; gy < GRID_H; gy++) {
        for (let gx = 0; gx < GRID_W; gx++) {
          const v = heat[gy * GRID_W + gx];
          if (!v) continue;
          ctx.fillStyle = heatColor(Math.sqrt(v / maxV));
          ctx.fillRect(gx * STEP_SIZE, gy * STEP_SIZE, STEP_SIZE, STEP_SIZE);
        }
      }
    }

    // Barriers in amber
    const barrier = barrierRef.current;
    ctx.fillStyle = 'rgba(251,191,36,0.72)';
    for (let gy = 0; gy < GRID_H; gy++) {
      for (let gx = 0; gx < GRID_W; gx++) {
        if (barrier[gy * GRID_W + gx]) {
          ctx.fillRect(gx * STEP_SIZE, gy * STEP_SIZE, STEP_SIZE, STEP_SIZE);
        }
      }
    }

    // Background guide rings
    [60, 120, 180, 240].forEach(r => {
      ctx.beginPath();
      ctx.arc(CENTER_X, CENTER_Y, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 1;
      ctx.stroke();
    });

    // Gaussian σ rings — theoretical distribution for an unbiased walk
    // σ = STEP_SIZE * √(steps/2); within radius r: 1 − e^(−r²/2σ²)
    if (showGaussianRef.current && stepsRef.current > 0) {
      const sigma = STEP_SIZE * Math.sqrt(stepsRef.current / 2);
      const rings = [
        { mult: 1, pct: '39%', alpha: 0.85 },
        { mult: 2, pct: '86%', alpha: 0.55 },
        { mult: 3, pct: '99%', alpha: 0.30 },
      ];
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      ctx.setLineDash([6, 5]);
      rings.forEach(({ mult, pct, alpha }) => {
        const rad = sigma * mult;
        ctx.beginPath();
        ctx.arc(CENTER_X, CENTER_Y, rad, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(52,211,153,${alpha})`;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        if (rad > 14) {
          ctx.fillStyle = `rgba(52,211,153,${alpha})`;
          ctx.fillText(`${mult}σ (${pct})`, CENTER_X, CENTER_Y - rad - 4);
        }
      });
      ctx.setLineDash([]);
    }

    // Particles
    const particles = particlesRef.current;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = particleColor(p.steps, 0.18);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
      ctx.fillStyle = particleColor(p.steps, 0.85);
      ctx.fill();
    }

    // Origin crosshair
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(CENTER_X - 14, CENTER_Y); ctx.lineTo(CENTER_X + 14, CENTER_Y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(CENTER_X, CENTER_Y - 14); ctx.lineTo(CENTER_X, CENTER_Y + 14); ctx.stroke();
    ctx.setLineDash([]);

    // Canvas mode indicator overlay
    if (canvasModeRef.current !== 'normal') {
      const label = canvasModeRef.current === 'barrier'
        ? '✦ DRAW WALLS — click / drag'
        : '✦ ERASE WALLS — click / drag';
      const color = canvasModeRef.current === 'barrier'
        ? 'rgba(251,191,36,0.9)'
        : 'rgba(248,81,73,0.9)';
      ctx.font = 'bold 11px system-ui';
      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.fillText(label, 10, 20);
    }
  }, []);

  // ── Advance simulation by one tick ───────────────────────────────────────
  const tick = useCallback(() => {
    const particles = particlesRef.current;
    const spt     = stepsPerTickRef.current;
    const repro   = reproductionRef.current;
    const bias    = driftXRef.current;
    const barrier = barrierRef.current;
    const heat    = heatmapRef.current;

    for (let s = 0; s < spt; s++) {
      const newOnes = [];
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        const [nx, ny] = nextStep(p.x, p.y, bias, barrier);
        p.x = nx; p.y = ny; p.steps++;

        // Record heatmap visit
        const gx = Math.floor(nx / STEP_SIZE);
        const gy = Math.floor(ny / STEP_SIZE);
        const idx = gy * GRID_W + gx;
        heat[idx]++;
        if (heat[idx] > heatMaxRef.current) heatMaxRef.current = heat[idx];

        // Particle reproduction — models branching chain reactions
        if (repro && particles.length + newOnes.length < MAX_PARTICLES) {
          if (Math.random() < REPRODUCTION_CHANCE) {
            newOnes.push({ x: nx, y: ny, steps: 0 });
          }
        }
      }
      if (newOnes.length) particles.push(...newOnes);
    }
    stepsRef.current += spt;
  }, []);

  // ── Compute live stats ────────────────────────────────────────────────────
  const computeStats = useCallback(() => {
    const particles = particlesRef.current;
    if (!particles.length) return;
    let sum = 0, max = 0;
    for (const p of particles) {
      const d = Math.sqrt((p.x - CENTER_X) ** 2 + (p.y - CENTER_Y) ** 2);
      sum += d;
      if (d > max) max = d;
    }
    setStats({
      count: particles.length,
      steps: stepsRef.current,
      avg:   (sum / particles.length).toFixed(1),
      max:   max.toFixed(1),
    });
  }, []);

  // ── RAF animation loop ────────────────────────────────────────────────────
  const loop = useCallback((timestamp) => {
    if (!runningRef.current) return;
    const interval = Math.round(410 - speedRef.current * 4);
    if (timestamp - lastTickRef.current >= interval) {
      tick();
      computeStats();
      lastTickRef.current = timestamp;
    }
    drawFrame();
    rafRef.current = requestAnimationFrame(loop);
  }, [tick, computeStats, drawFrame]);

  useEffect(() => {
    if (running) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(loop);
    }
  }, [speed, running, loop]);

  // ── Start / Pause ─────────────────────────────────────────────────────────
  const toggleRun = useCallback(() => {
    if (runningRef.current) {
      runningRef.current = false;
      setRunning(false);
      cancelAnimationFrame(rafRef.current);
    } else {
      if (!particlesRef.current.length) initParticles(numParticlesRef.current);
      runningRef.current = true;
      setRunning(true);
      rafRef.current = requestAnimationFrame(loop);
    }
  }, [initParticles, loop]);

  // ── Reset ─────────────────────────────────────────────────────────────────
  const reset = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    cancelAnimationFrame(rafRef.current);
    initParticles(numParticlesRef.current);
    const canvas = canvasRef.current;
    if (canvas) canvas.getContext('2d').clearRect(0, 0, CANVAS_W, CANVAS_H);
    setStats({ count: numParticlesRef.current, steps: 0, avg: '0.0', max: '0.0' });
    drawFrame();
  }, [initParticles, drawFrame]);

  // ── Barrier / erase ───────────────────────────────────────────────────────
  const clearBarriers = useCallback(() => {
    barrierRef.current = new Uint8Array(GRID_W * GRID_H);
    if (!runningRef.current) drawFrame();
  }, [drawFrame]);

  const getCanvasXY = useCallback((e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return [
      (e.clientX - rect.left) * CANVAS_W / rect.width,
      (e.clientY - rect.top)  * CANVAS_H / rect.height,
    ];
  }, []);

  const paintAt = useCallback((e) => {
    const mode = canvasModeRef.current;
    if (mode === 'normal') return;
    const [cx, cy] = getCanvasXY(e);
    const gcx = Math.floor(cx / STEP_SIZE);
    const gcy = Math.floor(cy / STEP_SIZE);
    const val = mode === 'barrier' ? 1 : 0;
    for (let dy = -BRUSH_RADIUS; dy <= BRUSH_RADIUS; dy++) {
      for (let dx = -BRUSH_RADIUS; dx <= BRUSH_RADIUS; dx++) {
        const gx = gcx + dx, gy = gcy + dy;
        if (gx >= 0 && gx < GRID_W && gy >= 0 && gy < GRID_H) {
          barrierRef.current[gy * GRID_W + gx] = val;
        }
      }
    }
    if (!runningRef.current) drawFrame();
  }, [getCanvasXY, drawFrame]);

  const handleMouseDown  = useCallback((e) => { isDrawingRef.current = true;  paintAt(e); }, [paintAt]);
  const handleMouseMove  = useCallback((e) => { if (isDrawingRef.current) paintAt(e); },    [paintAt]);
  const handleMouseUp    = useCallback(()  => { isDrawingRef.current = false; },             []);
  const handleMouseLeave = useCallback(()  => { isDrawingRef.current = false; },             []);

  // ── Boot ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    initParticles(numParticles);
    drawFrame();
    setStats(s => ({ ...s, count: numParticles }));
    return () => cancelAnimationFrame(rafRef.current);
  }, []); // eslint-disable-line

  const driftLabel = driftX === 0 ? 'None'
    : driftX > 0 ? `→ ${(driftX * 100).toFixed(0)}%`
    : `← ${(-driftX * 100).toFixed(0)}%`;

  return (
    React.createElement(React.Fragment, null,
      React.createElement('header', null,
        React.createElement('h1', null, 'Random Walks: Turning Chance into Knowledge'),
        React.createElement('p', { className: 'subtitle' },
          'An interactive simulation of the Monte Carlo method — Metropolis & Ulam, 1949'
        )
      ),

      React.createElement('div', { className: 'layout' },

        // Canvas panel
        React.createElement('div', { className: 'canvas-wrapper' },
          React.createElement('canvas', {
            ref: canvasRef,
            width: CANVAS_W,
            height: CANVAS_H,
            className: canvasMode === 'barrier' ? 'barrier-mode' : canvasMode === 'erase' ? 'erase-mode' : '',
            onMouseDown: handleMouseDown,
            onMouseMove: handleMouseMove,
            onMouseUp: handleMouseUp,
            onMouseLeave: handleMouseLeave,
          }),
          React.createElement('div', { className: 'legend' },
            React.createElement('span', null, 'Young'),
            React.createElement('div', { className: 'legend-bar' }),
            React.createElement('span', null, 'Old')
          )
        ),

        // Sidebar
        React.createElement('div', { className: 'sidebar' },

          // Stats card
          React.createElement('div', { className: 'card' },
            React.createElement('h2', null, 'Live Statistics'),
            React.createElement('div', { className: 'stats-grid' },
              React.createElement('div', { className: 'stat-box' },
                React.createElement('div', { className: 'label' }, 'Particles'),
                React.createElement('div', { className: 'value' }, stats.count)
              ),
              React.createElement('div', { className: 'stat-box' },
                React.createElement('div', { className: 'label' }, 'Steps'),
                React.createElement('div', { className: 'value' }, stats.steps)
              ),
              React.createElement('div', { className: 'stat-box' },
                React.createElement('div', { className: 'label' }, 'Avg Distance'),
                React.createElement('div', { className: 'value' }, stats.avg)
              ),
              React.createElement('div', { className: 'stat-box' },
                React.createElement('div', { className: 'label' }, 'Max Distance'),
                React.createElement('div', { className: 'value' }, stats.max)
              )
            )
          ),

          // Simulation card
          React.createElement('div', { className: 'card' },
            React.createElement('h2', null, 'Simulation'),

            React.createElement('div', { className: 'control-row' },
              React.createElement('div', { className: 'control-label' },
                React.createElement('span', null, 'Particles'),
                React.createElement('span', { className: 'val' }, numParticles)
              ),
              React.createElement('input', { type: 'range', min: 5, max: 500, step: 5,
                value: numParticles, onChange: e => setNumParticles(+e.target.value) })
            ),

            React.createElement('div', { className: 'control-row' },
              React.createElement('div', { className: 'control-label' },
                React.createElement('span', null, 'Speed'),
                React.createElement('span', { className: 'val' }, speed)
              ),
              React.createElement('input', { type: 'range', min: 1, max: 100,
                value: speed, onChange: e => setSpeed(+e.target.value) })
            ),

            React.createElement('div', { className: 'control-row' },
              React.createElement('div', { className: 'control-label' },
                React.createElement('span', null, 'Steps / tick'),
                React.createElement('span', { className: 'val' }, stepsPerTick)
              ),
              React.createElement('input', { type: 'range', min: 1, max: 20,
                value: stepsPerTick, onChange: e => setStepsPerTick(+e.target.value) })
            ),

            React.createElement('div', { className: 'control-row' },
              React.createElement('div', { className: 'control-label' },
                React.createElement('span', null, 'X Drift'),
                React.createElement('span', { className: 'val' }, driftLabel)
              ),
              React.createElement('input', { type: 'range', min: -1, max: 1, step: 0.05,
                value: driftX, onChange: e => setDriftX(+e.target.value) })
            ),

            React.createElement('div', { className: 'btn-row' },
              React.createElement('button', {
                className: `btn-primary${running ? '' : ' is-paused'}`,
                onClick: toggleRun
              }, running ? 'Pause' : 'Start'),
              React.createElement('button', { className: 'btn-secondary', onClick: reset }, 'Reset')
            )
          ),

          // Canvas mode card
          React.createElement('div', { className: 'card' },
            React.createElement('h2', null, 'Canvas Mode'),
            React.createElement('div', { className: 'mode-btns' },
              React.createElement('button', {
                className: `mode-btn${canvasMode === 'normal' ? ' active-normal' : ''}`,
                onClick: () => setCanvasMode('normal')
              }, 'Normal'),
              React.createElement('button', {
                className: `mode-btn${canvasMode === 'barrier' ? ' active-barrier' : ''}`,
                onClick: () => setCanvasMode('barrier')
              }, 'Draw Wall'),
              React.createElement('button', {
                className: `mode-btn${canvasMode === 'erase' ? ' active-erase' : ''}`,
                onClick: () => setCanvasMode('erase')
              }, 'Erase')
            ),
            React.createElement('p', { className: 'mode-hint' },
              canvasMode === 'barrier'
                ? 'Click and drag on the canvas to paint amber walls. Particles bounce off them — try enclosing a region or drawing a maze.'
                : canvasMode === 'erase'
                ? 'Click and drag to erase previously drawn walls.'
                : 'Switch to Draw Wall to place barriers, or Erase to remove them.'
            ),
            React.createElement('button', {
              className: 'btn-danger',
              style: { width: '100%', marginTop: '9px' },
              onClick: clearBarriers
            }, 'Clear All Walls')
          ),

          // Overlays card
          React.createElement('div', { className: 'card' },
            React.createElement('h2', null, 'Overlays'),

            React.createElement('div', { className: 'toggle-row' },
              React.createElement('span', null, 'Heatmap (visit density)'),
              React.createElement('label', { className: 'toggle-switch' },
                React.createElement('input', { type: 'checkbox', checked: showHeatmap,
                  onChange: e => setShowHeatmap(e.target.checked) }),
                React.createElement('span', { className: 'toggle-slider' })
              )
            ),
            React.createElement('p', { className: 'mode-hint', style: { marginBottom: '10px' } },
              'Colors each grid cell by how often particles have visited it — dark blue (rare) → cyan → white (frequent). Reveals the probability distribution as it builds up.'
            ),

            React.createElement('div', { className: 'toggle-row' },
              React.createElement('span', null, 'Gaussian σ rings'),
              React.createElement('label', { className: 'toggle-switch' },
                React.createElement('input', { type: 'checkbox', checked: showGaussian,
                  onChange: e => setShowGaussian(e.target.checked) }),
                React.createElement('span', { className: 'toggle-slider' })
              )
            ),
            React.createElement('p', { className: 'mode-hint', style: { marginBottom: '10px' } },
              'Shows where theory predicts the cloud should be: σ = step × √(t/2). Green dashed rings at 1σ (39%), 2σ (86%), 3σ (99%). Drift will pull particles away from the rings.'
            ),

            React.createElement('div', { className: 'toggle-row' },
              React.createElement('span', null, 'Particle reproduction'),
              React.createElement('label', { className: 'toggle-switch' },
                React.createElement('input', { type: 'checkbox', checked: reproduction,
                  onChange: e => setReproduction(e.target.checked) }),
                React.createElement('span', { className: 'toggle-slider' })
              )
            ),
            React.createElement('p', { className: 'mode-hint' },
              `Particles occasionally split — a model of branching chain reactions, one of the original motivations for Monte Carlo at Los Alamos. Cap: ${MAX_PARTICLES}.`
            )
          ),

          // Explanation card
          React.createElement('div', { className: 'card' },
            React.createElement('h2', null, "What you're seeing"),
            React.createElement('div', { className: 'explanation' },
              React.createElement('p', null,
                'Each particle follows a ',
                React.createElement('strong', null, 'random walk'),
                ': at every step it moves up, down, left, or right. No single trajectory is predictable, yet the whole cloud expands as a ',
                React.createElement('strong', null, 'Gaussian distribution'),
                ' — average distance grows as ',
                React.createElement('em', null, '√steps'),
                '.'
              ),
              React.createElement('p', null,
                React.createElement('strong', null, 'Barriers'),
                ' redirect walkers, showing how Monte Carlo handles boundary conditions. Enclose a region and watch diffusion fill it from inside.'
              ),
              React.createElement('p', null,
                React.createElement('strong', null, 'X Drift'),
                ' tilts the step probabilities, shifting the cloud rightward or leftward — a simple model of a field or flow acting on particles.'
              ),
              React.createElement('p', null,
                React.createElement('strong', null, 'σ Rings'),
                ' overlay the ',
                React.createElement('em', null, 'theoretical'),
                ' Gaussian. When drift is on, the cloud drifts off the rings — randomness still shapes the spread, but the mean shifts.'
              ),
              React.createElement('p', null,
                'This is the core insight of ',
                React.createElement('strong', null, 'Metropolis & Ulam (1949)'),
                ': run ',
                React.createElement('span', { className: 'pill' }, 'N'),
                ' independent random trials on a computer and the aggregate reveals properties of systems too complicated for direct calculation. ',
                React.createElement('em', null, 'Randomness is method, not noise.')
              )
            )
          )

        ) // end sidebar
      ) // end layout
    ) // end Fragment
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(
  React.createElement(App)
);
