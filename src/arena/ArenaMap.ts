import { encodeGrid, GRID_COLS, GRID_ROWS, packGrid, unpackGrid } from '../coop/grid';
import { buildArena } from '../level/buildArena';
import type { MapConfig } from '../map';

/**
 * The arena terrain: a grid of 16px cells. Built on the host from a stage
 * map (mirrored 2×2 into a big scrolling field with the base in the middle)
 * and copied to every student, who then only receives the cells that change.
 */

export const CELL = 16;

export const EMPTY = 0;
export const BRICK = 1;
export const STEEL = 2;
export const WATER = 3;
export const BUSH = 4;
export const ICE = 5;
// Bricks of the base ring: enemies break them, players' shots pass over.
export const BASE_BRICK = 6;

const CHARS = '.bswjiB';

export function cellChar(value: number): string {
  return CHARS[value] ?? '.';
}

export function charCell(char: string): number {
  const index = CHARS.indexOf(char);
  return index < 0 ? EMPTY : index;
}

export function blocksTank(value: number): boolean {
  return value === BRICK || value === STEEL || value === WATER || value === BASE_BRICK;
}

export function blocksShot(value: number): boolean {
  return value === BRICK || value === STEEL || value === BASE_BRICK;
}

export interface Point {
  x: number;
  y: number;
}

export class ArenaMap {
  public readonly cols: number;
  public readonly rows: number;
  public readonly width: number;
  public readonly height: number;
  public readonly cells: Uint8Array;
  public version = 0;

  constructor(cols: number, rows: number, cells?: Uint8Array) {
    this.cols = cols;
    this.rows = rows;
    this.width = cols * CELL;
    this.height = rows * CELL;
    this.cells = cells ?? new Uint8Array(cols * rows);
  }

  public get(col: number, row: number): number {
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) {
      return STEEL;
    }
    return this.cells[row * this.cols + col];
  }

  public at(x: number, y: number): number {
    return this.get(Math.floor(x / CELL), Math.floor(y / CELL));
  }

  public set(col: number, row: number, value: number): void {
    if (col >= 0 && row >= 0 && col < this.cols && row < this.rows) {
      this.cells[row * this.cols + col] = value;
    }
  }

  public fill(col: number, row: number, width: number, height: number, value: number): void {
    for (let r = row; r < row + height; r += 1) {
      for (let c = col; c < col + width; c += 1) {
        this.set(c, r, value);
      }
    }
  }

  public pack(): string {
    let text = '';
    for (let i = 0; i < this.cells.length; i += 1) {
      text += cellChar(this.cells[i]);
    }
    return packGrid(text);
  }

  public static unpack(cols: number, rows: number, packed: string): ArenaMap {
    const text = unpackGrid(packed);
    const map = new ArenaMap(cols, rows);
    for (let i = 0; i < map.cells.length; i += 1) {
      map.cells[i] = charCell(text[i] ?? '.');
    }
    return map;
  }

  /** Line of sight for shots: no brick/steel between the two points. */
  public clearShot(from: Point, to: Point): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const steps = Math.ceil(Math.hypot(dx, dy) / (CELL / 2));
    for (let i = 1; i < steps; i += 1) {
      const value = this.at(from.x + (dx * i) / steps, from.y + (dy * i) / steps);
      if (blocksShot(value)) {
        return false;
      }
    }
    return true;
  }
}

// --- Building an arena from a stage ---------------------------------------

export interface ArenaLayout {
  map: ArenaMap;
  base: Point;
  playerSpawns: Point[];
  enemySpawns: Point[];
  stations: { kind: 'shield' | 'repair'; x: number; y: number }[];
}

const TERRAIN_CHARS: Record<string, number> = { b: BRICK, s: STEEL, w: WATER, j: BUSH, i: ICE };

export function buildArenaLayout(mapConfig: MapConfig, stage: number): ArenaLayout {
  // The stage's widescreen field (88×52 cells), mirrored into a 2×2 arena
  const half = encodeGrid(buildArena(mapConfig, stage).getTerrainRegions());
  const cols = GRID_COLS * 2;
  const rows = GRID_ROWS * 2;
  const map = new ArenaMap(cols, rows);
  for (let row = 0; row < rows; row += 1) {
    const sourceRow = row < GRID_ROWS ? row : rows - 1 - row;
    for (let col = 0; col < cols; col += 1) {
      const sourceCol = col < GRID_COLS ? col : cols - 1 - col;
      map.cells[row * cols + col] = TERRAIN_CHARS[half[sourceRow * GRID_COLS + sourceCol]] ?? EMPTY;
    }
  }

  const cx = cols / 2;
  const cy = rows / 2;
  // Plaza around the base: cleared, base ring of bricks, steel corners
  map.fill(cx - 12, cy - 10, 24, 20, EMPTY);
  map.fill(cx - 5, cy - 5, 10, 10, BASE_BRICK);
  map.fill(cx - 3, cy - 3, 6, 6, EMPTY);
  [
    [cx - 12, cy - 10],
    [cx + 10, cy - 10],
    [cx - 12, cy + 8],
    [cx + 10, cy + 8],
  ].forEach(([col, row]) => map.fill(col, row, 2, 2, STEEL));

  const base = { x: cx * CELL, y: cy * CELL };

  // Players start around the plaza, enemies come from the outer edges
  const playerSpawns: Point[] = [];
  for (let i = 0; i < 8; i += 1) {
    const angle = (i / 8) * Math.PI * 2 + Math.PI / 8;
    playerSpawns.push({ x: base.x + Math.cos(angle) * 150, y: base.y + Math.sin(angle) * 120 });
  }
  const enemySpawns: Point[] = [
    [3, 3],
    [cx, 3],
    [cols - 3, 3],
    [3, cy],
    [cols - 3, cy],
    [3, rows - 3],
    [cx, rows - 3],
    [cols - 3, rows - 3],
  ].map(([col, row]) => ({ x: col * CELL, y: row * CELL }));
  enemySpawns.forEach((spawn) =>
    map.fill(Math.floor(spawn.x / CELL) - 3, Math.floor(spawn.y / CELL) - 3, 6, 6, EMPTY),
  );

  const stations: ArenaLayout['stations'] = [
    { kind: 'shield', x: base.x - 9 * CELL, y: base.y },
    { kind: 'repair', x: base.x + 9 * CELL, y: base.y },
  ];
  stations.forEach((station) =>
    map.fill(Math.floor(station.x / CELL) - 2, Math.floor(station.y / CELL) - 2, 4, 4, EMPTY),
  );

  return { map, base, playerSpawns, enemySpawns, stations };
}

// --- Enemy path finding ---------------------------------------------------

const COARSE = 2; // cells per path node (32px)
const BRICK_COST = 6;

/**
 * Distance-to-base field on a 32px grid. Steel and water are walls; bricks
 * cost extra (enemies shoot through them). Enemies walk downhill.
 */
export class FlowField {
  public readonly cols: number;
  public readonly rows: number;
  private dist: Float32Array;
  private builtVersion = -1;

  constructor(private readonly map: ArenaMap) {
    this.cols = Math.ceil(map.cols / COARSE);
    this.rows = Math.ceil(map.rows / COARSE);
    this.dist = new Float32Array(this.cols * this.rows);
  }

  public update(target: Point): void {
    if (this.builtVersion === this.map.version) {
      return;
    }
    this.builtVersion = this.map.version;
    const cost = new Float32Array(this.cols * this.rows);
    for (let row = 0; row < this.rows; row += 1) {
      for (let col = 0; col < this.cols; col += 1) {
        let wall = false;
        let brick = false;
        for (let r = 0; r < COARSE; r += 1) {
          for (let c = 0; c < COARSE; c += 1) {
            const value = this.map.get(col * COARSE + c, row * COARSE + r);
            if (value === STEEL || value === WATER) {
              wall = true;
            } else if (value === BRICK || value === BASE_BRICK) {
              brick = true;
            }
          }
        }
        cost[row * this.cols + col] = wall ? Infinity : brick ? BRICK_COST : 1;
      }
    }

    this.dist.fill(Infinity);
    const start = this.node(target.x, target.y);
    // Dijkstra with a simple binary heap
    const heap: number[] = [];
    const prio: number[] = [];
    const push = (node: number, d: number): void => {
      heap.push(node);
      prio.push(d);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (prio[p] <= prio[i]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        [prio[p], prio[i]] = [prio[i], prio[p]];
        i = p;
      }
    };
    const pop = (): [number, number] => {
      const top: [number, number] = [heap[0], prio[0]];
      const lastNode = heap.pop() as number;
      const lastPrio = prio.pop() as number;
      if (heap.length > 0) {
        heap[0] = lastNode;
        prio[0] = lastPrio;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && prio[l] < prio[m]) m = l;
          if (r < heap.length && prio[r] < prio[m]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          [prio[m], prio[i]] = [prio[i], prio[m]];
          i = m;
        }
      }
      return top;
    };
    this.dist[start] = 0;
    push(start, 0);
    while (heap.length > 0) {
      const [node, d] = pop();
      if (d > this.dist[node]) continue;
      const col = node % this.cols;
      const row = (node - col) / this.cols;
      for (const [dc, dr] of NEIGHBOURS) {
        const nc = col + dc;
        const nr = row + dr;
        if (nc < 0 || nr < 0 || nc >= this.cols || nr >= this.rows) continue;
        const next = nr * this.cols + nc;
        const step = cost[next];
        if (step === Infinity) continue;
        const nd = d + step;
        if (nd < this.dist[next]) {
          this.dist[next] = nd;
          push(next, nd);
        }
      }
    }
  }

  /** Centre of the neighbouring path node closest to the base. */
  public nextStep(x: number, y: number): Point | null {
    const node = this.node(x, y);
    const col = node % this.cols;
    const row = (node - col) / this.cols;
    let best = this.dist[node];
    let bestNode = -1;
    for (const [dc, dr] of NEIGHBOURS) {
      const nc = col + dc;
      const nr = row + dr;
      if (nc < 0 || nr < 0 || nc >= this.cols || nr >= this.rows) continue;
      const next = nr * this.cols + nc;
      if (this.dist[next] < best) {
        best = this.dist[next];
        bestNode = next;
      }
    }
    if (bestNode < 0) {
      return null;
    }
    const size = CELL * COARSE;
    return {
      x: (bestNode % this.cols) * size + size / 2,
      y: Math.floor(bestNode / this.cols) * size + size / 2,
    };
  }

  private node(x: number, y: number): number {
    const size = CELL * COARSE;
    const col = Math.max(0, Math.min(this.cols - 1, Math.floor(x / size)));
    const row = Math.max(0, Math.min(this.rows - 1, Math.floor(y / size)));
    return row * this.cols + col;
  }
}

const NEIGHBOURS: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

// --- Movement shared by host and every device ------------------------------

export const TANK_RADIUS = 13;

/**
 * Moves a circle by (dx, dy) and slides it along walls (never sticks on
 * corners). Same code on every device, so a tank's own prediction and the
 * host agree.
 */
export function moveCircle(
  map: ArenaMap,
  pos: Point,
  dx: number,
  dy: number,
  radius = TANK_RADIUS,
): Point {
  const distance = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(distance / 4));
  let x = pos.x;
  let y = pos.y;
  for (let i = 0; i < steps; i += 1) {
    x += dx / steps;
    y += dy / steps;
    for (let pass = 0; pass < 2; pass += 1) {
      const pushed = pushOut(map, x, y, radius);
      x = pushed.x;
      y = pushed.y;
    }
  }
  x = Math.max(radius, Math.min(map.width - radius, x));
  y = Math.max(radius, Math.min(map.height - radius, y));
  return { x, y };
}

function pushOut(map: ArenaMap, x: number, y: number, radius: number): Point {
  const minCol = Math.floor((x - radius) / CELL);
  const maxCol = Math.floor((x + radius) / CELL);
  const minRow = Math.floor((y - radius) / CELL);
  const maxRow = Math.floor((y + radius) / CELL);
  for (let row = minRow; row <= maxRow; row += 1) {
    for (let col = minCol; col <= maxCol; col += 1) {
      if (!blocksTank(map.get(col, row))) {
        continue;
      }
      const left = col * CELL;
      const top = row * CELL;
      const nearX = Math.max(left, Math.min(x, left + CELL));
      const nearY = Math.max(top, Math.min(y, top + CELL));
      let ox = x - nearX;
      let oy = y - nearY;
      let dist = Math.hypot(ox, oy);
      if (dist >= radius) {
        continue;
      }
      if (dist === 0) {
        // Centre inside the cell: push out along the shortest side
        const toLeft = x - left;
        const toRight = left + CELL - x;
        const toTop = y - top;
        const toBottom = top + CELL - y;
        const min = Math.min(toLeft, toRight, toTop, toBottom);
        ox = min === toLeft ? -1 : min === toRight ? 1 : 0;
        oy = min === toTop ? -1 : min === toBottom ? 1 : 0;
        dist = 0;
        x += ox * (min + radius);
        y += oy * (min + radius);
        continue;
      }
      const push = radius - dist;
      x += (ox / dist) * push;
      y += (oy / dist) * push;
    }
  }
  return { x, y };
}

/** Turns `from` toward `to` (radians) by at most `maxStep`. */
export function turnToward(from: number, to: number, maxStep: number): number {
  let diff = ((to - from + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  if (Math.abs(diff) <= maxStep) {
    return to;
  }
  return from + Math.sign(diff) * maxStep;
}
