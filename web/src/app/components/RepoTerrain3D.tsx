"use client";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { motion } from "framer-motion";

interface GNode {
  id: string;
  name: string;
  path: string;
  type: string;
  color: string;
  importance: number;
  lines: number;
}

interface GEdge {
  source: string | GNode;
  target: string | GNode;
}

export interface RepoTerrainData {
  nodes: GNode[];
  edges: GEdge[];
  stats: { total_files: number; total_edges: number; languages: Record<string, number> };
}

export interface PinInfo {
  id: string;
  kind: "peak" | "entry" | "test" | "config" | "docs" | "hotspot";
  color: string;
  label: string;
  x: number;
  z: number;
  y: number;
  nodeId: string;
}

interface Props {
  data: RepoTerrainData;
  width: number;
  height: number;
  onPinClick?: (pin: PinInfo) => void;
  selectedPinId?: string | null;
}

const TERRAIN_SIZE = 6;
const TERRAIN_SEGMENTS = 140;
const TERRAIN_HEIGHT_SCALE = 1.6;
const PEAK_POS = new THREE.Vector3(0, 0, 0);

const PIN_COLORS = {
  peak:    "#f4f4f4",
  entry:   "#e41e26",
  test:    "#e41e26",
  config:  "#6b7280",
  docs:    "#c9d1d9",
  hotspot: "#8b95a1",
};

function pickPinKind(node: GNode): PinInfo["kind"] {
  const p = node.path.toLowerCase();
  if (/readme/.test(p)) return "docs";
  if (node.type === "docs") return "docs";
  if (node.type === "test" || /\btest/.test(p) || /_test\.|\.test\./.test(p)) return "test";
  if (node.type === "config" || /\.(toml|yaml|yml|json|ini|cfg)$/.test(p)) return "config";
  if (/__main__|\bmain\.(py|ts|tsx|js)$|index\.(ts|tsx|js)$/.test(p)) return "entry";
  return "hotspot";
}

// 2D position lookup: Fruchterman-Reingold-like radial placement driven by importance.
// We don't run a full force sim — we just place high-importance nodes near the peak
// and spread the rest in a spiral, then squash onto the terrain plane.
function layoutNodes(nodes: GNode[]): Map<string, { x: number; z: number }> {
  const out = new Map<string, { x: number; z: number }>();
  const sorted = [...nodes].sort((a, b) => b.importance - a.importance);
  const phi = Math.PI * (3 - Math.sqrt(5)); // golden angle
  sorted.forEach((n, i) => {
    if (i === 0) {
      out.set(n.id, { x: 0, z: 0 });
      return;
    }
    // Radius grows with rank; higher-importance nodes stay closer to peak.
    const rank = i / sorted.length;
    const radius = Math.sqrt(rank) * (TERRAIN_SIZE / 2 - 0.6) + 0.25;
    const angle = i * phi;
    out.set(n.id, {
      x: Math.cos(angle) * radius,
      z: Math.sin(angle) * radius,
    });
  });
  return out;
}

// Gaussian-summed heightmap vertex shader + contour line fragment shader.
// Adds a VERY subtle slow rolling wave — long wavelengths and slow phase so
// the contours drift rather than strobe. Amplitude scales with radial
// distance so the centre peak stays stable and pins don't visibly jitter.
const terrainVertex = /* glsl */ `
  uniform float uTime;
  varying vec3 vLocalPos;
  varying vec3 vNormal;
  void main() {
    vec3 p = position;
    float r = length(p.xz);
    // Deadzone radius of 0.9 where the centre peak stays locked, then
    // amplitude ramps up smoothly to the rim. Max amp trimmed to 0.03
    // (was 0.06) so the motion is ocean-slow, not glitchy.
    float waveAmp = smoothstep(0.9, 2.6, r) * 0.03;
    // Longer wavelengths (1.1 + 0.9 vs 2.3 + 2.1) and much slower phase
    // (0.25 + 0.2 vs 0.9 + 0.7) = slow roll, no shimmer.
    float wave = sin(p.x * 1.1 + uTime * 0.25) * cos(p.z * 0.9 - uTime * 0.20);
    p.y += wave * waveAmp;
    vLocalPos = p;
    vNormal = normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const terrainFragment = /* glsl */ `
  precision highp float;
  varying vec3 vLocalPos;
  varying vec3 vNormal;
  uniform float uTime;
  uniform vec3 uBaseColor;
  uniform vec3 uLineColor;

  void main() {
    float h = vLocalPos.y;                            // elevation (post-rotation)
    // isolines every ~0.08 units, anti-aliased via fwidth
    float scale = 14.0;
    float band  = h * scale;
    float dist  = abs(fract(band) - 0.5);
    float line  = 1.0 - smoothstep(0.06, 0.18, dist);

    // dim the very lowest ring so the base disc doesn't glow
    float lowFade = smoothstep(0.0, 0.12, h);

    // steeper slopes get slightly brighter, flat tops stay subtle
    float slope = 1.0 - clamp(vNormal.y, 0.0, 1.0);
    float brightness = mix(0.55, 1.0, slope) * lowFade;

    vec3 color = mix(uBaseColor, uLineColor, line * brightness);

    // radial vignette on the flat footprint (XZ plane)
    float r = length(vLocalPos.xz) / 3.2;
    color *= 1.0 - smoothstep(0.85, 1.4, r) * 0.45;

    gl_FragColor = vec4(color, 1.0);
  }
`;

export default function RepoTerrain3D({ data, width, height, onPinClick, selectedPinId }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [hoveredPin, setHoveredPin] = useState<PinInfo | null>(null);
  const pinsRef = useRef<PinInfo[]>([]);
  // Camera distance — mutable so the zoom UI / wheel can adjust it without
  // rebuilding the whole Three scene. Ref instead of state so the animation
  // loop (not subject to React renders) can read it every frame.
  const distRef = useRef<number>(6.8);
  const MIN_DIST = 2.6;
  const MAX_DIST = 14.0;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0a0b0e);

    const camera = new THREE.PerspectiveCamera(32, width / height, 0.1, 100);
    camera.position.set(0, 4.5, 6.8);
    camera.lookAt(0, 0.6, 0);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(width, height);
    mount.appendChild(renderer.domElement);

    // ── heightmap ────────────────────────────────────────────────────────────
    const positions = layoutNodes(data.nodes);
    // Gaussian bumps — peak (most central node) has largest amplitude.
    const sorted = [...data.nodes].sort((a, b) => b.importance - a.importance);
    const bumps = sorted.map((n, i) => {
      const { x, z } = positions.get(n.id)!;
      const baseAmp = n.importance * 1.6 + (i === 0 ? 0.6 : 0);
      // peak is always tallest and at origin
      return { x, z, amp: baseAmp, sigma: 0.45 + Math.max(0, 0.5 - n.importance) };
    });

    const geom = new THREE.PlaneGeometry(TERRAIN_SIZE, TERRAIN_SIZE, TERRAIN_SEGMENTS, TERRAIN_SEGMENTS);
    geom.rotateX(-Math.PI / 2);
    const pos = geom.attributes.position;
    const nodeHeights = new Map<string, number>();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      let h = 0;
      for (const b of bumps) {
        const d2 = (x - b.x) * (x - b.x) + (z - b.z) * (z - b.z);
        h += b.amp * Math.exp(-d2 / (2 * b.sigma * b.sigma));
      }
      // subtle overall dome so the terrain doesn't look flat at edges
      const r = Math.sqrt(x * x + z * z);
      h += Math.max(0, 0.5 - r * 0.22) * 0.25;
      pos.setY(i, h * TERRAIN_HEIGHT_SCALE);
    }
    pos.needsUpdate = true;
    geom.computeVertexNormals();

    // pin heights = sample the deformed terrain at node positions
    for (const n of data.nodes) {
      const { x, z } = positions.get(n.id)!;
      let h = 0;
      for (const b of bumps) {
        const d2 = (x - b.x) * (x - b.x) + (z - b.z) * (z - b.z);
        h += b.amp * Math.exp(-d2 / (2 * b.sigma * b.sigma));
      }
      const r = Math.sqrt(x * x + z * z);
      h += Math.max(0, 0.5 - r * 0.22) * 0.25;
      nodeHeights.set(n.id, h * TERRAIN_HEIGHT_SCALE);
    }

    const terrainMat = new THREE.ShaderMaterial({
      vertexShader: terrainVertex,
      fragmentShader: terrainFragment,
      uniforms: {
        uTime:      { value: 0 },
        uBaseColor: { value: new THREE.Color(0x0c0d10) },
        // Octopus red (#e41e26) — matches the mascot, the GITHUB nav link,
        // the OctaGit wordmark, and the PIP INSTALL OCTAGIT accent.
        uLineColor: { value: new THREE.Color(0xe41e26) },
      },
    });

    const terrain = new THREE.Mesh(geom, terrainMat);
    scene.add(terrain);

    // ── base disc (darker plate under terrain) ──────────────────────────────
    const baseGeom = new THREE.CircleGeometry(TERRAIN_SIZE * 0.48, 96);
    baseGeom.rotateX(-Math.PI / 2);
    const baseMat = new THREE.MeshBasicMaterial({ color: 0x050608, side: THREE.DoubleSide });
    const base = new THREE.Mesh(baseGeom, baseMat);
    base.position.y = -0.02;
    scene.add(base);

    // ── compass ring ────────────────────────────────────────────────────────
    const compassGroup = new THREE.Group();
    const ringRadius = TERRAIN_SIZE * 0.48;
    const ringSegments = 128;
    const ringPts: THREE.Vector3[] = [];
    for (let i = 0; i <= ringSegments; i++) {
      const a = (i / ringSegments) * Math.PI * 2;
      ringPts.push(new THREE.Vector3(Math.cos(a) * ringRadius, 0.001, Math.sin(a) * ringRadius));
    }
    const ringGeom = new THREE.BufferGeometry().setFromPoints(ringPts);
    const ringMat = new THREE.LineBasicMaterial({ color: 0x3a424c });
    compassGroup.add(new THREE.Line(ringGeom, ringMat));

    // tick marks
    const tickCount = 96;
    const tickPts: THREE.Vector3[] = [];
    for (let i = 0; i < tickCount; i++) {
      const a = (i / tickCount) * Math.PI * 2;
      const x = Math.cos(a);
      const z = Math.sin(a);
      const major = i % 24 === 0;
      const inner = ringRadius - (major ? 0.18 : 0.08);
      tickPts.push(
        new THREE.Vector3(x * ringRadius, 0.001, z * ringRadius),
        new THREE.Vector3(x * inner,      0.001, z * inner),
      );
    }
    const tickGeom = new THREE.BufferGeometry().setFromPoints(tickPts);
    compassGroup.add(new THREE.LineSegments(tickGeom, new THREE.LineBasicMaterial({ color: 0x475058 })));
    scene.add(compassGroup);

    // Compass letter sprites
    const addLetter = (text: string, angle: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = 64; canvas.height = 64;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#c9d1d9";
      ctx.font = "500 36px 'IBM Plex Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, 32, 34);
      const tex = new THREE.CanvasTexture(canvas);
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
      sprite.scale.set(0.3, 0.3, 0.3);
      sprite.position.set(Math.cos(angle) * (ringRadius + 0.18), 0.05, Math.sin(angle) * (ringRadius + 0.18));
      scene.add(sprite);
    };
    addLetter("N", -Math.PI / 2);
    addLetter("E", 0);
    addLetter("S",  Math.PI / 2);
    addLetter("W",  Math.PI);

    // ── dashed route (peak → top-importance edges) ─────────────────────────
    const edgesAtPeak = data.edges
      .map((e) => {
        const srcId = typeof e.source === "object" ? (e.source as GNode).id : e.source;
        const tgtId = typeof e.target === "object" ? (e.target as GNode).id : e.target;
        return { srcId, tgtId };
      })
      .filter((e) => e.srcId === sorted[0]?.id || e.tgtId === sorted[0]?.id)
      .slice(0, 6);

    const routePoints: THREE.Vector3[] = [];
    for (const e of edgesAtPeak) {
      const otherId = e.srcId === sorted[0]?.id ? e.tgtId : e.srcId;
      const other = positions.get(otherId);
      if (!other) continue;
      const peakY = nodeHeights.get(sorted[0].id) ?? 1.2;
      const otherY = nodeHeights.get(otherId) ?? 0;
      // arc from peak down to neighbour
      const segments = 24;
      for (let i = 0; i <= segments; i++) {
        const t = i / segments;
        const x = THREE.MathUtils.lerp(0, other.x, t);
        const z = THREE.MathUtils.lerp(0, other.z, t);
        const y = THREE.MathUtils.lerp(peakY, otherY, t) + 0.04;
        routePoints.push(new THREE.Vector3(x, y, z));
        if (i < segments) routePoints.push(new THREE.Vector3(x, y, z)); // duplicate for line-segments
      }
    }
    if (routePoints.length >= 2) {
      const routeGeom = new THREE.BufferGeometry().setFromPoints(routePoints);
      const routeMat = new THREE.LineDashedMaterial({
        color: 0xe6edf5,
        dashSize: 0.06,
        gapSize: 0.04,
        transparent: true,
        opacity: 0.7,
      });
      const route = new THREE.LineSegments(routeGeom, routeMat);
      route.computeLineDistances();
      scene.add(route);
    }

    // ── pins ─────────────────────────────────────────────────────────────────
    const pinGroup = new THREE.Group();
    const pinRoot: { pin: PinInfo; mesh: THREE.Mesh; line: THREE.Line }[] = [];

    // pick up to 8 "interesting" nodes to place a pin on
    const candidates = sorted.slice(0, 24);
    const chosen: GNode[] = [];
    // Always include peak as the top flag
    if (sorted[0]) chosen.push(sorted[0]);
    // Then take the most-diverse-kind neighbors (tests, config, docs, entries…)
    const seenKinds = new Set<string>();
    seenKinds.add(pickPinKind(sorted[0] ?? { path: "" } as GNode));
    for (const n of candidates.slice(1)) {
      const k = pickPinKind(n);
      if (!seenKinds.has(k)) {
        chosen.push(n);
        seenKinds.add(k);
      }
      if (chosen.length >= 7) break;
    }

    for (const node of chosen) {
      const { x, z } = positions.get(node.id)!;
      const h = nodeHeights.get(node.id) ?? 0;
      const kind = node === sorted[0] ? "peak" : pickPinKind(node);
      const color = PIN_COLORS[kind];

      // thin vertical line from terrain to pin head
      const lineGeom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, h, z),
        new THREE.Vector3(x, h + 0.5, z),
      ]);
      const lineMat = new THREE.LineBasicMaterial({ color: 0x8b95a1, transparent: true, opacity: 0.55 });
      const line = new THREE.Line(lineGeom, lineMat);
      pinGroup.add(line);

      // pin head (sphere)
      const pinGeom = new THREE.SphereGeometry(0.1, 20, 14);
      const pinMat = new THREE.MeshBasicMaterial({ color });
      const pinMesh = new THREE.Mesh(pinGeom, pinMat);
      pinMesh.position.set(x, h + 0.5, z);
      pinGroup.add(pinMesh);

      // flag on the peak
      if (kind === "peak") {
        // white circle badge behind the pin
        const ringG = new THREE.RingGeometry(0.14, 0.17, 32);
        const ringM = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.9 });
        const ring = new THREE.Mesh(ringG, ringM);
        ring.position.set(x, h + 0.5, z);
        pinGroup.add(ring);

        // flag emblem: a small rectangular flag attached to the top of the pin
        const flagGeom = new THREE.PlaneGeometry(0.22, 0.14);
        const flagMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
        const flag = new THREE.Mesh(flagGeom, flagMat);
        flag.position.set(x + 0.12, h + 0.68, z);
        pinGroup.add(flag);

        // flagpole
        const poleGeom = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(x, h, z),
          new THREE.Vector3(x, h + 0.78, z),
        ]);
        const poleMat = new THREE.LineBasicMaterial({ color: 0xffffff });
        pinGroup.add(new THREE.Line(poleGeom, poleMat));
      }

      const pinInfo: PinInfo = {
        id: `pin-${node.id}`,
        kind,
        color,
        label: node.name,
        x, z, y: h + 0.5,
        nodeId: node.id,
      };
      pinRoot.push({ pin: pinInfo, mesh: pinMesh, line });
    }
    scene.add(pinGroup);
    pinsRef.current = pinRoot.map((p) => p.pin);

    // ── raycaster for hover/click ───────────────────────────────────────────
    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2(1e3, 1e3);
    const onMove = (e: MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    };
    const onClick = () => {
      raycaster.setFromCamera(mouse, camera);
      const hits = raycaster.intersectObjects(pinRoot.map((p) => p.mesh));
      if (hits.length > 0 && onPinClick) {
        const hitMesh = hits[0].object as THREE.Mesh;
        const found = pinRoot.find((p) => p.mesh === hitMesh);
        if (found) onPinClick(found.pin);
      }
    };
    renderer.domElement.addEventListener("mousemove", onMove);
    renderer.domElement.addEventListener("click", onClick);

    // ── orbit interaction ───────────────────────────────────────────────────
    let isDragging = false;
    let dragStartX = 0, dragStartY = 0;
    let rotY = 0, rotX = 0.55;
    let targetRotY = 0, targetRotX = 0.55;
    const onDown = (e: MouseEvent) => { isDragging = true; dragStartX = e.clientX; dragStartY = e.clientY; };
    const onUp = () => { isDragging = false; };
    const onDrag = (e: MouseEvent) => {
      if (!isDragging) return;
      const dx = (e.clientX - dragStartX) / width;
      const dy = (e.clientY - dragStartY) / height;
      targetRotY -= dx * 2;
      targetRotX = THREE.MathUtils.clamp(targetRotX - dy * 1.2, -0.1, 1.0);
      dragStartX = e.clientX;
      dragStartY = e.clientY;
    };
    renderer.domElement.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("mousemove", onDrag);

    // Wheel zoom — scrolling over the canvas adjusts distRef in real time.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // deltaY > 0 = wheel down = zoom out; negate for natural feel.
      const factor = 1 + e.deltaY * 0.001;
      distRef.current = Math.max(MIN_DIST, Math.min(MAX_DIST, distRef.current * factor));
    };
    renderer.domElement.addEventListener("wheel", onWheel, { passive: false });

    // ── animate ──────────────────────────────────────────────────────────────
    const clock = new THREE.Clock();
    const idleRotSpeed = 0.06;
    let frameId: number;
    const hoveredMeshes = new Set<THREE.Mesh>();
    const animate = () => {
      const t = clock.getElapsedTime();
      terrainMat.uniforms.uTime.value = t;

      if (!isDragging) targetRotY += idleRotSpeed * 0.016;
      rotY += (targetRotY - rotY) * 0.08;
      rotX += (targetRotX - rotX) * 0.08;

      const dist = distRef.current;
      camera.position.x = Math.sin(rotY) * Math.cos(rotX) * dist;
      camera.position.z = Math.cos(rotY) * Math.cos(rotX) * dist;
      camera.position.y = 0.6 + Math.sin(rotX) * dist;
      camera.lookAt(0, 0.6, 0);

      // pin pulse + hover scale
      raycaster.setFromCamera(mouse, camera);
      const hits = new Set(raycaster.intersectObjects(pinRoot.map((p) => p.mesh)).map((h) => h.object));
      hoveredMeshes.clear();
      let hovered: PinInfo | null = null;
      for (const p of pinRoot) {
        const isSelected = selectedPinId === p.pin.id;
        const isHover = hits.has(p.mesh);
        if (isHover) { hovered = p.pin; hoveredMeshes.add(p.mesh); }
        const base = 1 + Math.sin(t * 2 + p.pin.x * 4) * 0.06;
        const scale = (isHover || isSelected) ? 1.6 : base;
        p.mesh.scale.setScalar(scale);
      }
      setHoveredPin((prev) => (prev?.id === hovered?.id ? prev : hovered));

      renderer.render(scene, camera);
      frameId = requestAnimationFrame(animate);
    };
    animate();

    return () => {
      cancelAnimationFrame(frameId);
      renderer.domElement.removeEventListener("mousemove", onMove);
      renderer.domElement.removeEventListener("click", onClick);
      renderer.domElement.removeEventListener("mousedown", onDown);
      renderer.domElement.removeEventListener("wheel", onWheel);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("mousemove", onDrag);
      mount.removeChild(renderer.domElement);
      geom.dispose();
      terrainMat.dispose();
      renderer.dispose();
    };
    // we intentionally rebuild the scene when data or size changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, width, height]);

  // Pulse distRef smoothly rather than jumping — caller just pokes a
  // direction and the animate loop eases into it next frame.
  const bumpZoom = (delta: number) => {
    distRef.current = Math.max(MIN_DIST, Math.min(MAX_DIST, distRef.current + delta));
  };

  return (
    <div className="relative" style={{ width, height }}>
      <div ref={mountRef} className="absolute inset-0" />

      {/* Zoom controls — stacked top-right of the canvas. Scroll-wheel also works. */}
      <div className="absolute top-3 right-3 flex flex-col gap-1.5 z-10">
        <button
          onClick={() => bumpZoom(-1.2)}
          className="w-8 h-8 rounded-full bg-black/60 border border-white/15 text-white/75 hover:bg-[#e41e26]/20 hover:text-[#e41e26] hover:border-[#e41e26]/50 text-[16px] leading-none flex items-center justify-center transition-colors"
          aria-label="zoom in"
          title="Zoom in (scroll up)"
        >
          +
        </button>
        <button
          onClick={() => bumpZoom(1.2)}
          className="w-8 h-8 rounded-full bg-black/60 border border-white/15 text-white/75 hover:bg-[#e41e26]/20 hover:text-[#e41e26] hover:border-[#e41e26]/50 text-[16px] leading-none flex items-center justify-center transition-colors"
          aria-label="zoom out"
          title="Zoom out (scroll down)"
        >
          −
        </button>
        <button
          onClick={() => { distRef.current = 6.8; }}
          className="w-8 h-8 rounded-full bg-black/60 border border-white/15 text-white/60 hover:bg-white/10 hover:text-white text-[10px] leading-none flex items-center justify-center transition-colors"
          aria-label="reset zoom"
          title="Reset zoom"
        >
          ⟲
        </button>
      </div>

      {hoveredPin && (
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          className="absolute pointer-events-none bg-black/80 border border-white/15 rounded px-2 py-1 font-mono text-[10px] text-white/85"
          style={{ left: 12, top: 12 }}
        >
          <span className="text-[#e41e26] mr-2">●</span>
          {hoveredPin.label}
        </motion.div>
      )}
    </div>
  );
}
