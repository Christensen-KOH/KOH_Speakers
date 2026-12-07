import { getSkin } from '../cosmetics/Cosmetics';
import type { SkinId } from '../cosmetics/Cosmetics';
import type { ArenaEvent, ArenaSnapshot } from '../live/protocol';

import type { ArenaLayout } from './ArenaMap';
import {
  ArenaMap,
  BASE_BRICK,
  blocksShot,
  BRICK,
  BUSH,
  CELL,
  charCell,
  ICE,
  STEEL,
  WATER,
} from './ArenaMap';
import type { ArenaControls } from './ArenaControls';
import { TOUCH_STICK_RADIUS } from './ArenaControls';
import { BULLET_RADIUS, ENEMIES, PLAYER_MAX_HP, PLAYER_MAX_SHIELD, STATION_RADIUS } from './ArenaRules';
import type { EnemyKind } from './ArenaRules';
import { sfx } from './sfx';

export const SLOT_COLORS = ['#f5b700', '#22b573', '#3d8bfd', '#ec4f9a', '#8f5cf7', '#ff7a1a', '#13b5c4', '#7b8aa0'];

const ENEMY_COLORS: Record<string, [string, string]> = {
  basic: ['#d64545', '#a82e2e'],
  fast: ['#ff8a3d', '#c9601f'],
  power: ['#b8408f', '#86296a'],
  armor: ['#7a5a48', '#523b2e'],
  boss: ['#4a3470', '#2d1f47'],
};

// How far behind the newest snapshot remote things are drawn (smooth even
// when packets arrive unevenly).
const INTERP_DELAY_MS = 100;

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  size: number;
  color: string;
  kind: 'spark' | 'smoke' | 'ring' | 'flash' | 'debris' | 'text';
  text?: string;
}

interface LocalBullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  ttl: number;
  big: boolean;
  color: string;
}

interface TimedSnap {
  at: number; // host ms
  snap: ArenaSnapshot;
}

export interface LocalPose {
  id: string;
  x: number;
  y: number;
  a: number;
  t: number;
  moving: boolean;
  alive: boolean;
}

export interface DrawTank {
  id: string;
  slot: number;
  x: number;
  y: number;
  a: number;
  t: number;
  hp: number;
  shield: number;
  alive: boolean;
  thinking: boolean;
  moving: boolean;
  skin: string;
  name: string;
}

export interface DrawEnemy {
  id: number;
  x: number;
  y: number;
  a: number;
  t: number;
  kind: string;
  hp: number;
  gold: boolean;
}

/**
 * Draws the arena on its own full-screen canvas, under the HUD. The same
 * view serves students and the teacher: snapshots in, 60fps picture out.
 */
export class ArenaView {
  public readonly canvas = document.createElement('canvas');
  public map: ArenaMap | null = null;
  public mapMode = false;
  public stations: ArenaLayout['stations'] = [];
  public mySlot = -1;
  public myId = '';
  // Title screen: camera drifts here, no minimap or arrows
  public demoFocus: { x: number; y: number } | null = null;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly controls: ArenaControls | null;
  private terrain: HTMLCanvasElement | null = null;
  private minimapImage: HTMLCanvasElement | null = null;
  private minimapVersion = -1;
  private snaps: TimedSnap[] = [];
  private clockOffset: number | null = null;
  private particles: Particle[] = [];
  private treads: { x: number; y: number; a: number; life: number }[] = [];
  private treadDistance = new Map<string, { x: number; y: number }>();
  private localBullets: LocalBullet[] = [];
  private flashUntil = new Map<string, number>();
  private lastHp = new Map<string, number>();
  private camX = 0;
  private camY = 0;
  private scale = 1;
  private shake = 0;
  private baseFlash = 0;
  private time = 0;
  private dpr = 1;
  private width = 0;
  private height = 0;
  private lastLocal: LocalPose | null = null;

  constructor(parent: HTMLElement, controls: ArenaControls | null) {
    this.controls = controls;
    this.canvas.className = 'tk-arena-canvas';
    const ctx = this.canvas.getContext('2d');
    if (ctx === null) {
      throw new Error('Canvas 2D is not available');
    }
    this.ctx = ctx;
    parent.prepend(this.canvas);
  }

  public destroy(): void {
    this.canvas.remove();
  }

  // --- Data in -----------------------------------------------------------------

  public setMap(map: ArenaMap): void {
    this.map = map;
    this.terrain = null;
    this.bushes = null;
    this.minimapVersion = -1;
  }

  /** A snapshot arrived (or was taken, on the host). */
  public pushSnapshot(snap: ArenaSnapshot): void {
    if (snap.g !== undefined) {
      this.setMap(ArenaMap.unpack(snap.cols, snap.rows, snap.g));
      this.map!.version = snap.gv;
    } else if (snap.gd !== undefined && this.map !== null) {
      for (let i = 0; i + 1 < snap.gd.length; i += 2) {
        const index = snap.gd[i] as number;
        const value = charCell(snap.gd[i + 1] as string);
        this.map.cells[index] = value;
        this.redrawCell(index % this.map.cols, Math.floor(index / this.map.cols));
      }
      this.map.version = snap.gv;
    }
    const now = performance.now();
    const offset = now - snap.ht;
    // Smallest offset seen recently = least network delay
    this.clockOffset = this.clockOffset === null ? offset : Math.min(offset, this.clockOffset + 0.5);
    if (this.snaps.length > 0 && snap.ht < this.snaps[this.snaps.length - 1].at) {
      // New stage: host clock restarted
      this.snaps = [];
      this.clockOffset = offset;
    }
    this.snaps.push({ at: snap.ht, snap });
    if (this.snaps.length > 30) {
      this.snaps.shift();
    }
    snap.events.forEach((event) => this.playEvent(event));
  }

  public latest(): ArenaSnapshot | null {
    return this.snaps.length > 0 ? this.snaps[this.snaps.length - 1].snap : null;
  }

  /** The local player's own shot, drawn at once (the host's copy is hidden). */
  public addLocalShot(x: number, y: number, vx: number, vy: number, big: boolean): void {
    this.localBullets.push({ x, y, vx, vy, ttl: 1.6, big, color: SLOT_COLORS[this.mySlot] ?? '#fff' });
    this.spawn({ x, y, vx: 0, vy: 0, life: 0.06, max: 0.06, size: big ? 16 : 11, color: '#fff6c8', kind: 'flash' });
    for (let i = 0; i < 4; i += 1) {
      const angle = Math.atan2(vy, vx) + (Math.random() - 0.5) * 0.8;
      const speed = 80 + Math.random() * 120;
      this.spawn({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 0.18, max: 0.18, size: 2, color: '#ffd36b', kind: 'spark' });
    }
  }

  public addShake(amount: number): void {
    this.shake = Math.min(14, this.shake + amount);
  }

  public floatText(x: number, y: number, text: string, color: string): void {
    this.spawn({ x, y, vx: 0, vy: -40, life: 1.1, max: 1.1, size: 15, color, kind: 'text', text });
  }

  // --- Interpolated world --------------------------------------------------------

  private renderTime(): number {
    if (this.clockOffset === null) {
      return 0;
    }
    return performance.now() - this.clockOffset - INTERP_DELAY_MS;
  }

  private bracket(): [TimedSnap, TimedSnap, number] | null {
    if (this.snaps.length === 0) {
      return null;
    }
    const t = this.renderTime();
    const snaps = this.snaps;
    if (t <= snaps[0].at) {
      return [snaps[0], snaps[0], 0];
    }
    for (let i = snaps.length - 1; i > 0; i -= 1) {
      if (snaps[i - 1].at <= t) {
        const a = snaps[i - 1];
        const b = snaps[i];
        if (t >= b.at) {
          return [b, b, 0];
        }
        return [a, b, (t - a.at) / Math.max(1, b.at - a.at)];
      }
    }
    const last = snaps[snaps.length - 1];
    return [last, last, 0];
  }

  public getTanks(): DrawTank[] {
    const pair = this.bracket();
    if (pair === null) return [];
    const [a, b, k] = pair;
    const before = new Map(a.snap.tanks.map((row) => [row[0], row]));
    return b.snap.tanks.map((row) => {
      const old = before.get(row[0]) ?? row;
      const respawned = old[9] !== row[9];
      const mix = respawned ? 1 : k;
      return {
        id: row[0],
        slot: row[1],
        x: lerp(old[2], row[2], mix),
        y: lerp(old[3], row[3], mix),
        a: lerpAngle(old[4], row[4], mix),
        t: lerpAngle(old[5], row[5], mix),
        hp: row[6],
        shield: row[7],
        alive: row[8] === 1,
        thinking: row[11] === 1,
        moving: row[12] === 1,
        skin: row[13],
        name: row[15],
      };
    });
  }

  public getEnemies(): DrawEnemy[] {
    const pair = this.bracket();
    if (pair === null) return [];
    const [a, b, k] = pair;
    const before = new Map(a.snap.enemies.map((row) => [row[0], row]));
    return b.snap.enemies.map((row) => {
      const old = before.get(row[0]) ?? row;
      return {
        id: row[0],
        x: lerp(old[1], row[1], k),
        y: lerp(old[2], row[2], k),
        a: lerpAngle(old[3], row[3], k),
        t: lerpAngle(old[4], row[4], k),
        kind: row[5],
        hp: row[6],
        gold: row[7] === 1,
      };
    });
  }

  // --- Camera ---------------------------------------------------------------------

  public clientToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - this.width / 2) / this.scale + this.camX,
      y: (clientY - rect.top - this.height / 2) / this.scale + this.camY,
    };
  }

  private updateCamera(dt: number, focus: { x: number; y: number }, aim: { x: number; y: number } | null): void {
    const map = this.map;
    if (map === null) return;
    const fitWhole = Math.min(this.width / map.width, this.height / map.height) * 0.96;
    let targetScale: number;
    let tx = focus.x;
    let ty = focus.y;
    if (this.mapMode) {
      targetScale = fitWhole;
      tx = map.width / 2;
      ty = map.height / 2;
    } else {
      // About 1000 world px across on a laptop, closer on phones
      // Same amount of battlefield on any screen shape: ~950×560 world px
      // on a laptop, a bit closer on touch screens
      const area = this.controls?.mode === 'touch' ? 380000 : 540000;
      targetScale = Math.max(fitWhole, Math.min(1.8, Math.sqrt((this.width * this.height) / area)));
      if (aim !== null) {
        const dx = aim.x - focus.x;
        const dy = aim.y - focus.y;
        const length = Math.hypot(dx, dy);
        const lead = Math.min(110, length * 0.22);
        if (length > 1) {
          tx += (dx / length) * lead;
          ty += (dy / length) * lead;
        }
      }
    }
    const k = 1 - Math.exp(-dt * 7);
    this.scale += (targetScale - this.scale) * (this.mapMode ? 0.2 : k);
    const halfW = this.width / 2 / this.scale;
    const halfH = this.height / 2 / this.scale;
    const clampX = (x: number): number => (map.width < halfW * 2 ? map.width / 2 : Math.max(halfW - 40, Math.min(map.width - halfW + 40, x)));
    const clampY = (y: number): number => (map.height < halfH * 2 ? map.height / 2 : Math.max(halfH - 40, Math.min(map.height - halfH + 40, y)));
    if (this.camX === 0 && this.camY === 0) {
      this.camX = clampX(tx);
      this.camY = clampY(ty);
    }
    this.camX += (clampX(tx) - this.camX) * k;
    this.camY += (clampY(ty) - this.camY) * k;
  }

  // --- Frame -------------------------------------------------------------------------

  public render(dt: number, local: LocalPose | null, aimWorld: { x: number; y: number } | null): void {
    this.time += dt;
    this.resize();
    const ctx = this.ctx;
    const map = this.map;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#c9d3df';
    ctx.fillRect(0, 0, this.width, this.height);
    if (map === null) {
      this.drawLoading();
      return;
    }
    if (this.terrain === null) {
      this.buildTerrain();
    }

    const latest = this.latest();
    const focus = this.demoFocus ?? (local && local.alive ? local : this.lastLocal ?? (latest ? latest.base : { x: map.width / 2, y: map.height / 2 }));
    if (local && local.alive) {
      this.lastLocal = local;
    }
    this.updateCamera(dt, focus, local && local.alive ? aimWorld : null);
    this.shake *= Math.exp(-dt * 10);
    const sx = (Math.random() - 0.5) * this.shake;
    const sy = (Math.random() - 0.5) * this.shake;

    ctx.save();
    ctx.translate(this.width / 2 + sx, this.height / 2 + sy);
    ctx.scale(this.scale, this.scale);
    ctx.translate(-this.camX, -this.camY);

    const view = this.visibleRect();
    ctx.imageSmoothingEnabled = this.scale < 1;
    ctx.drawImage(this.terrain!, view.x, view.y, view.w, view.h, view.x, view.y, view.w, view.h);
    this.drawWater(view);
    this.drawTreads(dt);
    this.drawStations();
    if (latest) this.drawBase(latest);

    const tanks = this.getTanks();
    const enemies = this.getEnemies();
    // Shadows, then bodies
    enemies.forEach((enemy) => this.drawShadow(enemy.x, enemy.y, enemy.kind === 'turret' ? 14 : ENEMIES[enemy.kind as EnemyKind]?.radius ?? 13));
    tanks.forEach((tank) => {
      if (tank.alive) this.drawShadow(...this.tankPos(tank, local));
    });
    enemies.forEach((enemy) => this.drawEnemy(enemy));
    tanks.forEach((tank) => {
      if (!tank.alive) return;
      const mine = local !== null && tank.id === local.id;
      const pose = mine ? { ...tank, x: local.x, y: local.y, a: local.a, t: local.t, moving: local.moving } : tank;
      this.trackTread(tank.id, pose.x, pose.y, pose.a, pose.moving);
      this.drawTank(pose, mine);
    });
    this.drawBullets(dt, latest);
    this.drawBushes(view, local);
    this.drawParticles(dt);
    tanks.forEach((tank) => {
      if (!tank.alive) return;
      const mine = local !== null && tank.id === local.id;
      this.drawTankHud(mine ? { ...tank, x: local.x, y: local.y } : tank, mine);
    });
    enemies.forEach((enemy) => this.drawEnemyBar(enemy));
    ctx.restore();

    if (this.demoFocus === null) {
      this.drawIndicators(latest, enemies, local);
      this.drawMinimap(tanks, enemies, local, latest);
    }
    this.drawSticks();
    this.drawVignette(tanks, local, latest);
  }

  private tankPos(tank: DrawTank, local: LocalPose | null): [number, number, number] {
    if (local !== null && tank.id === local.id) {
      return [local.x, local.y, 15];
    }
    return [tank.x, tank.y, 15];
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    if (width !== this.width || height !== this.height || dpr !== this.dpr) {
      this.width = width;
      this.height = height;
      this.dpr = dpr;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
  }

  private visibleRect(): { x: number; y: number; w: number; h: number } {
    const map = this.map!;
    const halfW = this.width / 2 / this.scale + 40;
    const halfH = this.height / 2 / this.scale + 40;
    const x = Math.max(0, Math.floor(this.camX - halfW));
    const y = Math.max(0, Math.floor(this.camY - halfH));
    const w = Math.min(map.width - x, Math.ceil(halfW * 2));
    const h = Math.min(map.height - y, Math.ceil(halfH * 2));
    return { x, y, w: Math.max(1, w), h: Math.max(1, h) };
  }

  private drawLoading(): void {
    const ctx = this.ctx;
    ctx.fillStyle = '#334155';
    ctx.font = '600 18px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Joining the battlefield…', this.width / 2, this.height / 2);
  }

  // --- Terrain ---------------------------------------------------------------------

  private buildTerrain(): void {
    const map = this.map!;
    const canvas = document.createElement('canvas');
    canvas.width = map.width;
    canvas.height = map.height;
    this.terrain = canvas;
    const ctx = canvas.getContext('2d')!;
    // Floor: light slate tiles, a tint per quarter (zones), the plaza
    const zones = ['#e9f3ee', '#eeeaf6', '#f6eee6', '#e8f0f8'];
    for (let zy = 0; zy < 2; zy += 1) {
      for (let zx = 0; zx < 2; zx += 1) {
        ctx.fillStyle = zones[zy * 2 + zx];
        ctx.fillRect((zx * map.width) / 2, (zy * map.height) / 2, map.width / 2, map.height / 2);
      }
    }
    ctx.fillStyle = 'rgba(15, 23, 42, 0.035)';
    for (let y = 0; y < map.height; y += 64) {
      for (let x = (y / 64) % 2 === 0 ? 0 : 64; x < map.width; x += 128) {
        ctx.fillRect(x, y, 64, 64);
      }
    }
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= map.width; x += 64) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, map.height);
    }
    for (let y = 0; y <= map.height; y += 64) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(map.width, y + 0.5);
    }
    ctx.stroke();
    // Zone borders
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.22)';
    ctx.setLineDash([12, 10]);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(map.width / 2, 0);
    ctx.lineTo(map.width / 2, map.height);
    ctx.moveTo(0, map.height / 2);
    ctx.lineTo(map.width, map.height / 2);
    ctx.stroke();
    ctx.setLineDash([]);
    // Base plaza
    const cx = map.width / 2;
    const cy = map.height / 2;
    ctx.fillStyle = '#d5dde8';
    roundRect(ctx, cx - 12 * CELL, cy - 10 * CELL, 24 * CELL, 20 * CELL, 28);
    ctx.fill();
    ctx.strokeStyle = 'rgba(245, 183, 0, 0.55)';
    ctx.lineWidth = 4;
    ctx.stroke();

    for (let row = 0; row < map.rows; row += 1) {
      for (let col = 0; col < map.cols; col += 1) {
        this.paintCell(ctx, col, row);
      }
    }
  }

  private redrawCell(col: number, row: number): void {
    if (this.terrain === null || this.map === null) return;
    const ctx = this.terrain.getContext('2d')!;
    // Repaint the floor under the cell, then the cell and its neighbours' edges
    for (let r = row - 1; r <= row + 1; r += 1) {
      for (let c = col - 1; c <= col + 1; c += 1) {
        if (c < 0 || r < 0 || c >= this.map.cols || r >= this.map.rows) continue;
        this.paintFloor(ctx, c, r);
      }
    }
    for (let r = row - 1; r <= row + 1; r += 1) {
      for (let c = col - 1; c <= col + 1; c += 1) {
        if (c < 0 || r < 0 || c >= this.map.cols || r >= this.map.rows) continue;
        this.paintCell(ctx, c, r);
      }
    }
    // Debris
    const x = col * CELL + CELL / 2;
    const y = row * CELL + CELL / 2;
    for (let i = 0; i < 3; i += 1) {
      this.spawn({ x, y, vx: (Math.random() - 0.5) * 160, vy: (Math.random() - 0.5) * 160, life: 0.5, max: 0.5, size: 3, color: '#c8643b', kind: 'debris' });
    }
  }

  private paintFloor(ctx: CanvasRenderingContext2D, col: number, row: number): void {
    const map = this.map!;
    const x = col * CELL;
    const y = row * CELL;
    const zone = (x < map.width / 2 ? 0 : 1) + (y < map.height / 2 ? 0 : 2);
    ctx.fillStyle = ['#e9f3ee', '#eeeaf6', '#f6eee6', '#e8f0f8'][zone];
    const cx = map.width / 2;
    const cy = map.height / 2;
    if (x >= cx - 12 * CELL && x < cx + 12 * CELL && y >= cy - 10 * CELL && y < cy + 10 * CELL) {
      ctx.fillStyle = '#d5dde8';
    }
    ctx.fillRect(x, y, CELL, CELL);
    if ((Math.floor(x / 64) + Math.floor(y / 64)) % 2 === 0) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.035)';
      ctx.fillRect(x, y, CELL, CELL);
    }
  }

  private paintCell(ctx: CanvasRenderingContext2D, col: number, row: number): void {
    const map = this.map!;
    const value = map.get(col, row);
    const x = col * CELL;
    const y = row * CELL;
    const below = map.get(col, row + 1);
    if (value === BRICK || value === BASE_BRICK) {
      const ring = value === BASE_BRICK;
      ctx.fillStyle = ring ? '#b9572f' : '#c8643b';
      ctx.fillRect(x, y, CELL, CELL);
      ctx.fillStyle = ring ? '#d9773f' : '#e07d4c';
      ctx.fillRect(x, y, CELL, CELL - 5);
      ctx.fillStyle = 'rgba(80, 30, 10, 0.35)';
      const offset = row % 2 === 0 ? 0 : 8;
      ctx.fillRect(x, y + 5, CELL, 1);
      ctx.fillRect(x + ((offset + 4) % CELL), y, 1, 5);
      ctx.fillRect(x + ((offset + 12) % CELL), y + 6, 1, 5);
      if (below !== value) {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.18)';
        ctx.fillRect(x, y + CELL, CELL, 4);
      }
      if (ring) {
        ctx.fillStyle = 'rgba(245, 183, 0, 0.35)';
        ctx.fillRect(x, y, CELL, 2);
      }
    } else if (value === STEEL) {
      ctx.fillStyle = '#7d8ea4';
      ctx.fillRect(x, y, CELL, CELL);
      ctx.fillStyle = '#b4c3d4';
      ctx.fillRect(x, y, CELL, CELL - 5);
      ctx.fillStyle = '#dfe7f0';
      ctx.fillRect(x + 3, y + 3, 5, 3);
      ctx.fillStyle = 'rgba(30, 41, 59, 0.35)';
      ctx.fillRect(x + CELL - 1, y, 1, CELL);
      if (below !== STEEL) {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.2)';
        ctx.fillRect(x, y + CELL, CELL, 4);
      }
    } else if (value === WATER) {
      ctx.fillStyle = '#4da6e0';
      ctx.fillRect(x, y, CELL, CELL);
    } else if (value === ICE) {
      ctx.fillStyle = '#d9f1fb';
      ctx.fillRect(x, y, CELL, CELL);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.fillRect(x + 2, y + 10, 8, 1);
      ctx.fillRect(x + 6, y + 4, 6, 1);
    }
  }

  private drawWater(view: { x: number; y: number; w: number; h: number }): void {
    const map = this.map!;
    const ctx = this.ctx;
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const c0 = Math.floor(view.x / CELL);
    const r0 = Math.floor(view.y / CELL);
    const c1 = Math.ceil((view.x + view.w) / CELL);
    const r1 = Math.ceil((view.y + view.h) / CELL);
    for (let row = r0; row < r1; row += 1) {
      for (let col = c0; col < c1; col += 1) {
        if (map.get(col, row) !== WATER || (col + row) % 3 !== 0) continue;
        const x = col * CELL + ((this.time * 12 + row * 7) % CELL);
        const y = row * CELL + 8;
        ctx.moveTo(x - 4, y);
        ctx.quadraticCurveTo(x, y - 3, x + 4, y);
      }
    }
    ctx.stroke();
  }

  private bushes: HTMLCanvasElement | null = null;

  // Bushes don't change: painted once, drawn over the tanks
  private drawBushes(view: { x: number; y: number; w: number; h: number }, local: LocalPose | null): void {
    const map = this.map!;
    const ctx = this.ctx;
    if (this.bushes === null) {
      const layer = document.createElement('canvas');
      layer.width = map.width;
      layer.height = map.height;
      const bctx = layer.getContext('2d')!;
      for (let row = 0; row < map.rows; row += 1) {
        for (let col = 0; col < map.cols; col += 1) {
          if (map.get(col, row) !== BUSH) continue;
          const x = col * CELL + CELL / 2;
          const y = row * CELL + CELL / 2;
          bctx.fillStyle = '#2f8a3d';
          bctx.beginPath();
          bctx.arc(x, y + 1, 10, 0, Math.PI * 2);
          bctx.fill();
          bctx.fillStyle = '#45ad52';
          bctx.beginPath();
          bctx.arc(x - 3, y - 2, 6, 0, Math.PI * 2);
          bctx.arc(x + 4, y - 1, 5, 0, Math.PI * 2);
          bctx.fill();
        }
      }
      this.bushes = layer;
    }
    ctx.drawImage(this.bushes, view.x, view.y, view.w, view.h, view.x, view.y, view.w, view.h);
    // Hiding in a bush: your own tank still shows through
    if (local !== null && local.alive && map.at(local.x, local.y) === BUSH) {
      ctx.globalAlpha = 0.5;
      const tank = this.getTanks().find((t) => t.id === local.id);
      if (tank) this.drawTank({ ...tank, x: local.x, y: local.y, a: local.a, t: local.t, moving: local.moving }, true);
      ctx.globalAlpha = 1;
    }
  }

  // --- Base and stations -------------------------------------------------------------

  private drawBase(snap: ArenaSnapshot): void {
    const ctx = this.ctx;
    const { x, y, hp, maxHp } = snap.base;
    this.baseFlash = Math.max(0, this.baseFlash - 0.03);
    const pulse = 1 + Math.sin(this.time * 3) * 0.05;
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = 'rgba(15,23,42,0.18)';
    ctx.beginPath();
    ctx.ellipse(3, 6, 28, 22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = hp > 0 ? '#1e293b' : '#475569';
    ctx.beginPath();
    ctx.arc(0, 0, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = this.baseFlash > 0 ? `rgba(239,68,68,${0.5 + this.baseFlash})` : '#f5b700';
    ctx.lineWidth = 4;
    ctx.stroke();
    if (hp > 0) {
      ctx.scale(pulse, pulse);
      star(ctx, 0, 0, 15, 7, '#f5b700');
    }
    ctx.restore();
    // Base health ring
    ctx.strokeStyle = hp / maxHp > 0.4 ? '#22c55e' : '#ef4444';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(x, y, 34, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * hp) / maxHp);
    ctx.stroke();
  }

  private drawStations(): void {
    const ctx = this.ctx;
    this.stations.forEach((station) => {
      const color = station.kind === 'shield' ? '#3d8bfd' : '#22c55e';
      ctx.save();
      ctx.translate(station.x, station.y);
      ctx.fillStyle = station.kind === 'shield' ? 'rgba(61,139,253,0.14)' : 'rgba(34,197,94,0.14)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.setLineDash([8, 6]);
      ctx.lineDashOffset = -this.time * 20;
      ctx.beginPath();
      ctx.arc(0, 0, STATION_RADIUS * 0.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      roundRect(ctx, -14, -14, 28, 28, 7);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = '700 16px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(station.kind === 'shield' ? '🛡' : '✚', 0, 1);
      ctx.font = '800 10px system-ui, sans-serif';
      ctx.fillStyle = '#1e293b';
      ctx.fillText(station.kind === 'shield' ? 'SHIELD STATION' : 'REPAIR BAY', 0, -30 + Math.sin(this.time * 2) * 2);
      ctx.restore();
    });
  }

  // --- Tanks -----------------------------------------------------------------------

  private drawShadow(x: number, y: number, radius: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.2)';
    ctx.beginPath();
    ctx.ellipse(x + 3, y + 5, radius + 2, radius * 0.85, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  private tankColors(tank: DrawTank): [string, string, string] {
    const skin = getSkin(tank.skin as SkinId);
    if (skin && skin.palettes.length > 0) {
      const frame = skin.frameSeconds ? Math.floor(this.time / skin.frameSeconds) % skin.palettes.length : 0;
      const p = skin.palettes[frame];
      return [rgb(p.mid), rgb(p.dark), rgb(p.light)];
    }
    const base = SLOT_COLORS[tank.slot] ?? '#f5b700';
    return [base, shade(base, -0.3), shade(base, 0.35)];
  }

  private drawTank(tank: DrawTank, mine: boolean): void {
    const ctx = this.ctx;
    const [body, dark, light] = this.tankColors(tank);
    const flash = this.hitFlash(tank.id, tank.hp + tank.shield);
    ctx.save();
    ctx.translate(tank.x, tank.y);
    if (mine) {
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 22, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.rotate(tank.a);
    this.drawHull(body, dark, light, 15, 12, tank.moving, tank.id);
    ctx.rotate(tank.t - tank.a);
    // Turret + barrel
    ctx.fillStyle = dark;
    roundRect(ctx, 2, -3.5, 20, 7, 2);
    ctx.fill();
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(19, -3.5, 3, 7);
    ctx.fillStyle = light;
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = dark;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (flash) {
      ctx.globalAlpha = 0.7;
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(0, 0, 17, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawHull(body: string, dark: string, light: string, halfL: number, halfW: number, moving: boolean, id: string | number): void {
    const ctx = this.ctx;
    // Tracks with moving tread lines
    ctx.fillStyle = '#334155';
    roundRect(ctx, -halfL, -halfW - 3, halfL * 2, 7, 3);
    ctx.fill();
    roundRect(ctx, -halfL, halfW - 4, halfL * 2, 7, 3);
    ctx.fill();
    ctx.fillStyle = '#64748b';
    const phase = moving ? (this.time * 40 + (typeof id === 'number' ? id : id.length)) % 5 : 0;
    for (let x = -halfL + phase; x < halfL; x += 5) {
      ctx.fillRect(x, -halfW - 2, 1.5, 5);
      ctx.fillRect(x, halfW - 3, 1.5, 5);
    }
    ctx.fillStyle = body;
    roundRect(ctx, -halfL + 1, -halfW + 1, halfL * 2 - 2, halfW * 2 - 2, 5);
    ctx.fill();
    ctx.fillStyle = light;
    roundRect(ctx, -halfL + 3, -halfW + 3, halfL * 2 - 8, 5, 2);
    ctx.fill();
    ctx.strokeStyle = dark;
    ctx.lineWidth = 1.5;
    roundRect(ctx, -halfL + 1, -halfW + 1, halfL * 2 - 2, halfW * 2 - 2, 5);
    ctx.stroke();
  }

  private drawEnemy(enemy: DrawEnemy): void {
    const ctx = this.ctx;
    if (enemy.kind === 'turret') {
      ctx.save();
      ctx.translate(enemy.x, enemy.y);
      ctx.fillStyle = '#475569';
      roundRect(ctx, -13, -13, 26, 26, 6);
      ctx.fill();
      ctx.rotate(enemy.t);
      ctx.fillStyle = '#f5b700';
      roundRect(ctx, 0, -3, 20, 6, 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    const def = ENEMIES[enemy.kind as EnemyKind] ?? ENEMIES.basic;
    let [body, dark] = ENEMY_COLORS[enemy.kind] ?? ENEMY_COLORS.basic;
    if (enemy.gold) {
      body = '#f2c12e';
      dark = '#b88a00';
    }
    const light = shade(body, 0.3);
    const size = def.radius / 13;
    const flash = this.hitFlash(`e${enemy.id}`, enemy.hp);
    // Team marker: every enemy stands on a red ring
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.75)';
    ctx.fillStyle = 'rgba(220, 38, 38, 0.12)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(enemy.x, enemy.y, def.radius + 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.save();
    ctx.translate(enemy.x, enemy.y);
    ctx.rotate(enemy.a);
    ctx.scale(size, size);
    const slim = enemy.kind === 'fast';
    this.drawHull(body, dark, light, slim ? 15 : 14, slim ? 10 : 12, true, enemy.id);
    if (enemy.kind === 'armor' || enemy.kind === 'boss') {
      ctx.fillStyle = dark;
      ctx.fillRect(-9, -8, 4, 16);
      ctx.fillRect(5, -8, 4, 16);
    }
    ctx.rotate(enemy.t - enemy.a);
    ctx.fillStyle = dark;
    if (enemy.kind === 'power' || enemy.kind === 'boss') {
      roundRect(ctx, 2, -6, 18, 4.5, 1.5);
      ctx.fill();
      roundRect(ctx, 2, 1.5, 18, 4.5, 1.5);
      ctx.fill();
    } else {
      roundRect(ctx, 2, -3, 18, 6, 2);
      ctx.fill();
    }
    ctx.fillStyle = enemy.gold ? '#dc2626' : light;
    ctx.beginPath();
    ctx.arc(0, 0, 7.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = dark;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (flash) {
      ctx.globalAlpha = 0.75;
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(0, 0, 16, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    if (enemy.gold && Math.random() < 0.15) {
      this.spawn({ x: enemy.x + (Math.random() - 0.5) * 24, y: enemy.y + (Math.random() - 0.5) * 24, vx: 0, vy: -20, life: 0.5, max: 0.5, size: 2.5, color: '#fff3b0', kind: 'spark' });
    }
  }

  private hitFlash(id: string, health: number): boolean {
    const before = this.lastHp.get(id);
    this.lastHp.set(id, health);
    const now = this.time;
    if (before !== undefined && health < before) {
      this.flashUntil.set(id, now + 0.09);
    }
    return (this.flashUntil.get(id) ?? 0) > now;
  }

  private drawTankHud(tank: DrawTank, mine: boolean): void {
    const ctx = this.ctx;
    const x = tank.x;
    const y = tank.y - 30;
    // HP (green) + Shield (blue)
    const width = 34;
    ctx.fillStyle = 'rgba(15,23,42,0.55)';
    roundRect(ctx, x - width / 2 - 1, y + 6, width + 2, 7, 3);
    ctx.fill();
    ctx.fillStyle = tank.hp > 35 ? '#22c55e' : '#ef4444';
    ctx.fillRect(x - width / 2, y + 7, (width * tank.hp) / PLAYER_MAX_HP, 3);
    ctx.fillStyle = '#60a5fa';
    ctx.fillRect(x - width / 2, y + 10, (width * tank.shield) / PLAYER_MAX_SHIELD, 2);
    // Name tag
    if (tank.name) {
      ctx.font = '700 11px system-ui, sans-serif';
      const label = mine ? `${tank.name} (you)` : tank.name;
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = mine ? 'rgba(245,183,0,0.95)' : 'rgba(15,23,42,0.75)';
      roundRect(ctx, x - w / 2, y - 10, w, 15, 7);
      ctx.fill();
      ctx.fillStyle = mine ? '#1e293b' : '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y - 2.5);
    }
    if (tank.thinking) {
      ctx.font = '18px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('💭', x + 24, y - 4 + Math.sin(this.time * 4) * 2);
    }
  }

  private drawEnemyBar(enemy: DrawEnemy): void {
    if (enemy.hp >= 100 || enemy.kind === 'turret') return;
    const ctx = this.ctx;
    const r = ENEMIES[enemy.kind as EnemyKind]?.radius ?? 13;
    ctx.fillStyle = 'rgba(15,23,42,0.55)';
    ctx.fillRect(enemy.x - 15, enemy.y - r - 10, 30, 4);
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(enemy.x - 15, enemy.y - r - 10, (30 * enemy.hp) / 100, 4);
  }

  private trackTread(id: string, x: number, y: number, a: number, moving: boolean): void {
    if (!moving) return;
    const last = this.treadDistance.get(id);
    if (last === undefined || Math.hypot(x - last.x, y - last.y) > 9) {
      this.treadDistance.set(id, { x, y });
      this.treads.push({ x, y, a, life: 4 });
      if (this.treads.length > 500) this.treads.shift();
    }
  }

  private drawTreads(dt: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = '#0f172a';
    for (const mark of this.treads) {
      mark.life -= dt;
      if (mark.life <= 0) continue;
      ctx.globalAlpha = (mark.life / 4) * 0.12;
      ctx.save();
      ctx.translate(mark.x, mark.y);
      ctx.rotate(mark.a);
      ctx.fillRect(-2, -13, 4, 4);
      ctx.fillRect(-2, 9, 4, 4);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
    this.treads = this.treads.filter((mark) => mark.life > 0);
  }

  // --- Bullets ---------------------------------------------------------------------

  private drawBullets(dt: number, latest: ArenaSnapshot | null): void {
    const ctx = this.ctx;
    // Host bullets, extrapolated from the newest snapshot (own shots hidden:
    // the local copies below are already on screen)
    if (latest !== null && this.clockOffset !== null) {
      const age = Math.min(0.15, (performance.now() - this.clockOffset - latest.ht) / 1000);
      latest.bullets.forEach((row) => {
        if (row[5] === this.mySlot && this.mySlot >= 0) return;
        const x = row[1] + row[3] * age;
        const y = row[2] + row[4] * age;
        if (this.map && blocksShot(this.map.at(x, y))) return;
        const enemy = row[5] === -1;
        this.drawBullet(x, y, row[3], row[4], row[7] === 1, enemy ? '#ff5a36' : SLOT_COLORS[row[5]] ?? '#f5b700');
      });
    }
    // Local predicted shots
    const map = this.map;
    const enemies = this.getEnemies();
    this.localBullets = this.localBullets.filter((bullet) => {
      bullet.ttl -= dt;
      const steps = 3;
      for (let i = 0; i < steps; i += 1) {
        bullet.x += (bullet.vx * dt) / steps;
        bullet.y += (bullet.vy * dt) / steps;
        if (map === null || bullet.ttl <= 0) return false;
        const value = map.at(bullet.x, bullet.y);
        if (value !== BASE_BRICK && blocksShot(value)) {
          this.impact(bullet.x, bullet.y, value === STEEL ? '#cbd5e1' : '#e07d4c');
          return false;
        }
        for (const enemy of enemies) {
          const r = (ENEMIES[enemy.kind as EnemyKind]?.radius ?? 13) + BULLET_RADIUS;
          if (enemy.kind !== 'turret' && Math.hypot(enemy.x - bullet.x, enemy.y - bullet.y) < r) {
            this.impact(bullet.x, bullet.y, '#fff3b0');
            return false;
          }
        }
      }
      this.drawBullet(bullet.x, bullet.y, bullet.vx, bullet.vy, bullet.big, bullet.color);
      return true;
    });
  }

  private drawBullet(x: number, y: number, vx: number, vy: number, big: boolean, color: string): void {
    const ctx = this.ctx;
    const speed = Math.hypot(vx, vy) || 1;
    const tail = big ? 22 : 16;
    const gradient = ctx.createLinearGradient(x, y, x - (vx / speed) * tail, y - (vy / speed) * tail);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.strokeStyle = gradient;
    ctx.lineWidth = big ? 7 : 4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x - (vx / speed) * tail, y - (vy / speed) * tail);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, big ? 4.5 : 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  private impact(x: number, y: number, color: string): void {
    for (let i = 0; i < 5; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 60 + Math.random() * 120;
      this.spawn({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 0.25, max: 0.25, size: 2, color, kind: 'spark' });
    }
  }

  // --- Events & particles ------------------------------------------------------------

  private onScreen(x: number, y: number, margin = 80): boolean {
    const halfW = this.width / 2 / this.scale + margin;
    const halfH = this.height / 2 / this.scale + margin;
    return Math.abs(x - this.camX) < halfW && Math.abs(y - this.camY) < halfH;
  }

  private playEvent(event: ArenaEvent): void {
    switch (event.k) {
      case 'boom':
        if (!this.onScreen(event.x, event.y)) return;
        this.explosion(event.x, event.y, event.big);
        if (event.big) sfx.explode(true);
        else sfx.brick();
        break;
      case 'hit':
        if (!this.onScreen(event.x, event.y)) return;
        this.impact(event.x, event.y, event.slot >= 0 ? '#ff5a36' : '#fff3b0');
        if (event.slot === this.mySlot) {
          this.addShake(6);
          sfx.hurt();
          this.floatText(event.x, event.y - 20, `-${event.dmg}`, '#ef4444');
        } else {
          sfx.hit();
        }
        break;
      case 'baseHit':
        this.baseFlash = 1;
        sfx.alarm();
        break;
      case 'baseLost':
        this.addShake(14);
        break;
      default:
        break;
    }
  }

  private explosion(x: number, y: number, big: boolean): void {
    const scale = big ? 1 : 0.45;
    this.spawn({ x, y, vx: 0, vy: 0, life: 0.12, max: 0.12, size: 34 * scale, color: '#fffbe6', kind: 'flash' });
    this.spawn({ x, y, vx: 0, vy: 0, life: 0.4, max: 0.4, size: 46 * scale, color: '#ffb020', kind: 'ring' });
    const count = big ? 16 : 6;
    for (let i = 0; i < count; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = (60 + Math.random() * 200) * scale;
      this.spawn({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 0.5, max: 0.5, size: 2.5, color: i % 2 ? '#ffb020' : '#ff5a36', kind: 'spark' });
    }
    if (big) {
      for (let i = 0; i < 6; i += 1) {
        this.spawn({ x: x + (Math.random() - 0.5) * 20, y: y + (Math.random() - 0.5) * 20, vx: (Math.random() - 0.5) * 30, vy: -20 - Math.random() * 30, life: 1.2, max: 1.2, size: 10 + Math.random() * 8, color: '#64748b', kind: 'smoke' });
      }
      if (this.lastLocal && Math.hypot(this.lastLocal.x - x, this.lastLocal.y - y) < 260) {
        this.addShake(4);
      }
    }
  }

  private spawn(particle: Particle): void {
    if (this.particles.length < 700) {
      this.particles.push(particle);
    }
  }

  private drawParticles(dt: number): void {
    const ctx = this.ctx;
    for (const p of this.particles) {
      p.life -= dt;
      if (p.life <= 0) continue;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.kind === 'spark' || p.kind === 'debris') {
        p.vx *= 0.92;
        p.vy *= 0.92;
      }
      const k = p.life / p.max;
      ctx.globalAlpha = Math.min(1, k * 1.5);
      if (p.kind === 'ring') {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 4 * k;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1 - k) + 4, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'flash') {
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (0.6 + k * 0.4), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'smoke') {
        ctx.globalAlpha = k * 0.35;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1.6 - k * 0.6), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'text') {
        ctx.font = `800 ${p.size}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(15,23,42,0.8)';
        ctx.strokeText(p.text ?? '', p.x, p.y);
        ctx.fillStyle = p.color;
        ctx.fillText(p.text ?? '', p.x, p.y);
      } else {
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
      }
    }
    ctx.globalAlpha = 1;
    this.particles = this.particles.filter((p) => p.life > 0);
  }

  // --- Screen overlays ----------------------------------------------------------------

  private worldToScreen(x: number, y: number): { x: number; y: number } {
    return { x: (x - this.camX) * this.scale + this.width / 2, y: (y - this.camY) * this.scale + this.height / 2 };
  }

  private drawIndicators(latest: ArenaSnapshot | null, enemies: DrawEnemy[], local: LocalPose | null): void {
    if (latest === null || this.mapMode) return;
    const ctx = this.ctx;
    const margin = 34;
    const arrow = (x: number, y: number, color: string, label: string): void => {
      const s = this.worldToScreen(x, y);
      if (s.x > 0 && s.y > 0 && s.x < this.width && s.y < this.height) return;
      const cx = this.width / 2;
      const cy = this.height / 2;
      const angle = Math.atan2(s.y - cy, s.x - cx);
      const t = Math.min(
        Math.abs((cx - margin) / (Math.cos(angle) || 1e-6)),
        Math.abs((cy - margin - 40) / (Math.sin(angle) || 1e-6)),
      );
      const px = cx + Math.cos(angle) * t;
      const py = cy + 20 + Math.sin(angle) * t;
      ctx.save();
      ctx.translate(px, py);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(0, 0, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(22, 0);
      ctx.lineTo(13, -7);
      ctx.lineTo(13, 7);
      ctx.fill();
      ctx.rotate(-angle);
      ctx.fillStyle = '#fff';
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 0, 1);
      ctx.restore();
    };
    const base = latest.base;
    const danger = enemies.some((e) => e.kind !== 'turret' && Math.hypot(e.x - base.x, e.y - base.y) < 380);
    arrow(base.x, base.y, danger || this.baseFlash > 0 ? '#ef4444' : '#f59e0b', '★');
    if (local !== null && local.alive) {
      enemies
        .filter((e) => e.kind !== 'turret' && Math.hypot(e.x - local.x, e.y - local.y) < 650)
        .slice(0, 6)
        .forEach((e) => arrow(e.x, e.y, 'rgba(214,69,69,0.85)', '!'));
    }
  }

  private drawMinimap(tanks: DrawTank[], enemies: DrawEnemy[], local: LocalPose | null, latest: ArenaSnapshot | null): void {
    const map = this.map!;
    const ctx = this.ctx;
    const width = this.width < 600 ? 120 : 176;
    const height = (width * map.height) / map.width;
    const x = this.width - width - 12;
    const y = this.minimapTop();
    if (this.minimapImage === null || this.minimapVersion !== map.version) {
      this.minimapVersion = map.version;
      const image = document.createElement('canvas');
      image.width = map.cols;
      image.height = map.rows;
      const ictx = image.getContext('2d')!;
      const data = ictx.createImageData(map.cols, map.rows);
      for (let i = 0; i < map.cells.length; i += 1) {
        const value = map.cells[i];
        const color =
          value === BRICK || value === BASE_BRICK ? [200, 100, 59, 255]
            : value === STEEL ? [125, 142, 164, 255]
              : value === WATER ? [77, 166, 224, 255]
                : value === BUSH ? [69, 173, 82, 255]
                  : [226, 232, 240, 200];
        data.data.set(color, i * 4);
      }
      ictx.putImageData(data, 0, 0);
      this.minimapImage = image;
    }
    ctx.save();
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = 'rgba(15,23,42,0.55)';
    roundRect(ctx, x - 4, y - 4, width + 8, height + 8, 8);
    ctx.fill();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.minimapImage, x, y, width, height);
    const sx = width / map.width;
    const sy = height / map.height;
    if (latest) {
      star(ctx, x + latest.base.x * sx, y + latest.base.y * sy, 5, 2.5, '#f5b700');
    }
    enemies.forEach((e) => {
      ctx.fillStyle = e.kind === 'turret' ? '#f5b700' : '#ef4444';
      ctx.fillRect(x + e.x * sx - 1.5, y + e.y * sy - 1.5, 3, 3);
    });
    tanks.forEach((t) => {
      if (!t.alive) return;
      const mine = local !== null && t.id === local.id;
      const px = mine ? local.x : t.x;
      const py = mine ? local.y : t.y;
      ctx.fillStyle = mine ? '#ffffff' : SLOT_COLORS[t.slot] ?? '#fff';
      ctx.beginPath();
      ctx.arc(x + px * sx, y + py * sy, mine ? 3.2 : 2.4, 0, Math.PI * 2);
      ctx.fill();
    });
    // Camera frame
    const halfW = this.width / 2 / this.scale;
    const halfH = this.height / 2 / this.scale;
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + (this.camX - halfW) * sx, y + (this.camY - halfH) * sy, halfW * 2 * sx, halfH * 2 * sy);
    ctx.restore();
  }

  // Just below the HUD bar, wherever it ends (it wraps on phones)
  private hudBottom = 66;
  private hudChecked = -1;
  private minimapTop(): number {
    if (this.time - this.hudChecked > 0.5) {
      this.hudChecked = this.time;
      const hud = document.querySelector('.tk-hud');
      const rect = hud && !(hud as HTMLElement).hidden ? hud.getBoundingClientRect() : null;
      const top = this.canvas.getBoundingClientRect().top;
      this.hudBottom = rect && rect.height > 0 ? Math.max(58, rect.bottom - top + 10) : 66;
    }
    return this.hudBottom;
  }

  private drawSticks(): void {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    const draw = (stick: { ox: number; oy: number; x: number; y: number } | null, color: string): void => {
      if (stick === null) return;
      const ox = stick.ox - rect.left;
      const oy = stick.oy - rect.top;
      let dx = stick.x - stick.ox;
      let dy = stick.y - stick.oy;
      const length = Math.hypot(dx, dy);
      if (length > TOUCH_STICK_RADIUS) {
        dx = (dx / length) * TOUCH_STICK_RADIUS;
        dy = (dy / length) * TOUCH_STICK_RADIUS;
      }
      ctx.fillStyle = 'rgba(15,23,42,0.18)';
      ctx.strokeStyle = 'rgba(255,255,255,0.7)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(ox, oy, TOUCH_STICK_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(ox + dx, oy + dy, 24, 0, Math.PI * 2);
      ctx.fill();
    };
    draw(this.controls?.leftStick ?? null, 'rgba(255,255,255,0.85)');
    draw(this.controls?.rightStick ?? null, 'rgba(255,90,54,0.85)');
  }

  private drawVignette(tanks: DrawTank[], local: LocalPose | null, latest: ArenaSnapshot | null): void {
    const ctx = this.ctx;
    const me = local ? tanks.find((t) => t.id === local.id) : undefined;
    if (me && me.alive && me.hp <= 30) {
      const pulse = 0.25 + Math.sin(this.time * 6) * 0.1;
      const gradient = ctx.createRadialGradient(this.width / 2, this.height / 2, Math.min(this.width, this.height) * 0.3, this.width / 2, this.height / 2, Math.max(this.width, this.height) * 0.7);
      gradient.addColorStop(0, 'rgba(239,68,68,0)');
      gradient.addColorStop(1, `rgba(239,68,68,${pulse})`);
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, this.width, this.height);
    }
    if (latest && latest.frozen > 0) {
      ctx.fillStyle = 'rgba(96,165,250,0.12)';
      ctx.fillRect(0, 0, this.width, this.height);
    }
  }
}

// --- Drawing helpers ---------------------------------------------------------------

function lerp(a: number, b: number, k: number): number {
  return a + (b - a) * k;
}

function lerpAngle(a: number, b: number, k: number): number {
  let diff = (b - a) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * k;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function star(ctx: CanvasRenderingContext2D, x: number, y: number, outer: number, inner: number, color: string): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
  }
  ctx.closePath();
  ctx.fill();
}

function rgb(color: [number, number, number]): string {
  return `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
}

function shade(hex: string, amount: number): string {
  const value = parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((c) =>
    Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount),
  );
  return `rgb(${channels.join(', ')})`;
}
