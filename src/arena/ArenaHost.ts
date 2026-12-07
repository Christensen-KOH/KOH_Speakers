import { EMP_DURATION, STEEL_FORTRESS_DURATION } from '../gimkit-economy';
import type {
  ArenaBulletRow,
  ArenaEnemyRow,
  ArenaEvent,
  ArenaInput,
  ArenaSnapshot,
  ArenaTankRow,
  CoopAction,
  CoopLoadout,
} from '../live/protocol';
import { COOP_MAX_TANKS, DEFAULT_SKIN, DEFAULT_TRAIL } from '../live/protocol';

import {
  ArenaLayout,
  ArenaMap,
  BASE_BRICK,
  BRICK,
  blocksShot,
  blocksTank,
  CELL,
  cellChar,
  EMPTY,
  FlowField,
  moveCircle,
  Point,
  STEEL,
  TANK_RADIUS,
  turnToward,
} from './ArenaMap';
import {
  BASE_MAX_HP,
  BASE_RADIUS,
  BULLET_RADIUS,
  BULLET_TTL,
  ENEMIES,
  EnemyKind,
  PLAYER_MAX_HP,
  PLAYER_MAX_SHIELD,
  playerSpeed,
  REPAIR,
  RESPAWN_SECONDS,
  SHIELD_CAN,
  shotBullets,
  SPAWN_PROTECTION_SECONDS,
  STATION_RADIUS,
  weaponFor,
} from './ArenaRules';

const SNAPSHOT_KEYFRAME_EVERY = 60;
const DISCONNECT_GRACE_MS = 15000;
const TURRET_SECONDS = 45;

export interface ArenaBalance {
  // Damage of one enemy hit on a player tank (100 HP).
  hitDamage: number;
  enemySpeedFactor: number;
  enemyCountFactor: number;
  spawnGapFactor: number;
}

export interface ArenaRosterEntry {
  id: string;
  nickname: string;
  connected: boolean;
}

interface PlayerTank {
  id: string;
  slot: number;
  nickname: string;
  x: number;
  y: number;
  a: number;
  t: number;
  hp: number;
  shield: number;
  alive: boolean;
  life: number;
  respawnAt: number;
  protectedUntil: number;
  kills: number;
  thinking: boolean;
  moving: boolean;
  loadout: CoopLoadout;
  skin: string;
  trail: string;
  lastShot: number;
  lastFireAt: number;
  lastPoseAt: number;
  disconnectedAt: number | null;
}

interface Enemy {
  id: number;
  kind: EnemyKind;
  gold: boolean;
  x: number;
  y: number;
  a: number;
  t: number;
  hp: number;
  maxHp: number;
  fireIn: number;
  thinkIn: number;
  target: Point | null;
  targetIsPlayer: boolean;
  stuck: number;
  wobble: number;
}

interface Bullet {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  slot: number; // -1 = enemy, -2 = turret
  playerId: string | null;
  shot: number;
  damage: number;
  big: boolean;
  breaksSteel: boolean;
  ttl: number;
}

/**
 * The one shared arena, simulated on the teacher's device. Students send
 * their own tank pose and shots; everything else happens here and goes out
 * as snapshots.
 */
export class ArenaHost {
  public readonly layout: ArenaLayout;
  public readonly map: ArenaMap;
  public readonly stage: number;
  public stageCleared = false;
  // Title-screen backdrop: the base never falls
  public invulnerableBase = false;
  public baseLost = false;
  // Notices for the host's own screen (the same events go to students).
  public onEvent: (event: ArenaEvent) => void = () => undefined;

  private readonly balance: ArenaBalance;
  private readonly flow: FlowField;
  private readonly players = new Map<string, PlayerTank>();
  private readonly waiting: string[] = [];
  private enemies: Enemy[] = [];
  private bullets: Bullet[] = [];
  private events: ArenaEvent[] = [];
  private changedCells: number[] = [];
  // A new player needs the whole map at once
  private forceKeyframe = false;
  private nextId = 1;
  private seq = 0;
  private time = 0;
  private baseHp = BASE_MAX_HP;
  private frozenUntil = 0;
  private fortressUntil = 0;
  private turret: { x: number; y: number; until: number; fireIn: number; a: number } | null = null;

  // Waves
  private readonly total: number;
  private spawned = 0;
  private spawnIn = 4;
  private readonly waveSize = 8;
  private wave = 0;
  private readonly bossStage: boolean;

  constructor(layout: ArenaLayout, stage: number, balance: ArenaBalance) {
    this.layout = layout;
    this.map = layout.map;
    this.stage = stage;
    this.balance = balance;
    this.flow = new FlowField(this.map);
    this.flow.update(layout.base);
    this.bossStage = stage % 5 === 0;
    this.total = Math.max(4, Math.round((10 + stage * 2.5) * balance.enemyCountFactor));
    this.events.push({ k: 'stage', n: stage });
  }

  // --- Players --------------------------------------------------------------

  /** Seats the room's players (up to 8 tanks; the rest answer and watch). */
  public syncRoster(entries: ArenaRosterEntry[], now: number): void {
    const ids = new Set(entries.map((entry) => entry.id));
    entries.forEach((entry) => {
      const tank = this.players.get(entry.id);
      if (tank !== undefined) {
        tank.nickname = entry.nickname;
        tank.disconnectedAt = entry.connected ? null : tank.disconnectedAt ?? now;
        return;
      }
      if (!entry.connected) {
        return;
      }
      const slot = this.freeSlot();
      if (slot < 0) {
        if (!this.waiting.includes(entry.id)) {
          this.waiting.push(entry.id);
        }
        return;
      }
      this.removeWaiting(entry.id);
      this.forceKeyframe = true;
      const spawn = this.layout.playerSpawns[slot % this.layout.playerSpawns.length];
      this.players.set(entry.id, {
        id: entry.id,
        slot,
        nickname: entry.nickname,
        x: spawn.x,
        y: spawn.y,
        a: Math.atan2(this.layout.base.y - spawn.y, this.layout.base.x - spawn.x) + Math.PI,
        t: 0,
        hp: PLAYER_MAX_HP,
        shield: 0,
        alive: true,
        life: 1,
        respawnAt: 0,
        protectedUntil: this.time + SPAWN_PROTECTION_SECONDS,
        kills: 0,
        thinking: false,
        moving: false,
        loadout: { weaponTier: 0, speedBoost: false, heavyArmor: false },
        skin: DEFAULT_SKIN,
        trail: DEFAULT_TRAIL,
        lastShot: 0,
        lastFireAt: -10,
        lastPoseAt: this.time,
        disconnectedAt: null,
      });
    });
    // Gone from the room, or away too long: free the tank for someone else
    this.players.forEach((tank, id) => {
      const away = tank.disconnectedAt !== null && now - tank.disconnectedAt > DISCONNECT_GRACE_MS;
      if (!ids.has(id) || away) {
        this.players.delete(id);
      }
    });
    for (let i = this.waiting.length - 1; i >= 0; i -= 1) {
      if (!ids.has(this.waiting[i])) {
        this.waiting.splice(i, 1);
      }
    }
  }

  /** Keep a few earlier players' state when the stage changes. */
  public adoptPlayers(previous: ArenaHost): void {
    previous.players.forEach((tank) => {
      const spawn = this.layout.playerSpawns[tank.slot % this.layout.playerSpawns.length];
      this.players.set(tank.id, {
        ...tank,
        x: spawn.x,
        y: spawn.y,
        alive: true,
        hp: PLAYER_MAX_HP,
        life: tank.life + 1,
        respawnAt: 0,
        protectedUntil: SPAWN_PROTECTION_SECONDS,
        lastShot: tank.lastShot,
        lastFireAt: -10,
        lastPoseAt: 0,
      });
    });
    this.waiting.push(...previous.waiting);
  }

  public getPlayerPose(id: string): { x: number; y: number; alive: boolean; life: number } | null {
    const tank = this.players.get(id);
    return tank ? { x: tank.x, y: tank.y, alive: tank.alive, life: tank.life } : null;
  }

  public isWaiting(id: string): boolean {
    return this.waiting.includes(id);
  }

  /** A pose + shots from a device (students over the network, teacher locally). */
  public applyInput(id: string, input: ArenaInput): void {
    const tank = this.players.get(id);
    if (tank === undefined) {
      return;
    }
    tank.thinking = input.th;
    tank.loadout = input.lo;
    tank.skin = input.sk;
    tank.trail = input.tr;
    tank.lastShot = Math.max(tank.lastShot, ...input.sh.map((shot) => shot.s), 0);
    if (!tank.alive || input.l !== tank.life) {
      // Knocked out, or a pose from before the respawn: the host's pose stands
      return;
    }

    // Sanity check: no faster than the tank can drive, never inside walls
    const elapsed = Math.max(0.05, this.time - tank.lastPoseAt);
    const maxStep = playerSpeed(tank.loadout, false) * elapsed * 1.6 + 24;
    let dx = input.x - tank.x;
    let dy = input.y - tank.y;
    const distance = Math.hypot(dx, dy);
    if (distance > maxStep) {
      dx = (dx / distance) * maxStep;
      dy = (dy / distance) * maxStep;
    }
    const pos = moveCircle(this.map, tank, dx, dy);
    tank.x = pos.x;
    tank.y = pos.y;
    tank.a = input.a;
    tank.t = input.t;
    tank.moving = input.mv;
    tank.lastPoseAt = this.time;

    const weapon = weaponFor(tank.loadout);
    input.sh.forEach((shot) => {
      if (this.time - tank.lastFireAt < weapon.cooldown * 0.6) {
        return;
      }
      tank.lastFireAt = this.time;
      tank.protectedUntil = 0;
      shotBullets(weapon, tank.x, tank.y, shot.a).forEach((spawn) => {
        this.bullets.push({
          id: this.nextId++,
          x: spawn.x,
          y: spawn.y,
          vx: spawn.vx,
          vy: spawn.vy,
          slot: tank.slot,
          playerId: tank.id,
          shot: shot.s * 4 + spawn.k,
          damage: weapon.damage,
          big: weapon.big,
          breaksSteel: weapon.breaksSteel,
          ttl: BULLET_TTL,
        });
      });
    });
  }

  /** Shop gadgets and on-map stations (already paid for on the device). */
  public applyAction(action: CoopAction, playerId: string, nickname: string): void {
    const tank = this.players.get(playerId);
    switch (action) {
      case 'shield-can':
        if (tank && tank.alive && this.nearStation(tank, 'shield')) {
          tank.shield = Math.min(PLAYER_MAX_SHIELD, tank.shield + SHIELD_CAN.shield);
        }
        return;
      case 'repair':
        if (tank && tank.alive && this.nearStation(tank, 'repair')) {
          tank.hp = PLAYER_MAX_HP;
        }
        return;
      case 'brick-builder':
        this.rebuildRing(BASE_BRICK);
        break;
      case 'steel-fortress':
        this.rebuildRing(STEEL);
        this.fortressUntil = this.time + STEEL_FORTRESS_DURATION;
        break;
      case 'auto-turret':
        this.turret = {
          x: this.layout.base.x,
          y: this.layout.base.y - 52,
          until: this.time + TURRET_SECONDS,
          fireIn: 0.5,
          a: -Math.PI / 2,
        };
        break;
      case 'emp-blast':
        this.frozenUntil = this.time + EMP_DURATION;
        this.events.push({ k: 'freeze', seconds: EMP_DURATION });
        break;
    }
    const toasts: Partial<Record<CoopAction, string>> = {
      'brick-builder': `🧱 ${nickname} rebuilt the base walls!`,
      'steel-fortress': `🏰 ${nickname} turned the base walls to steel!`,
      'auto-turret': `🗼 ${nickname} built an Auto-Turret!`,
      'emp-blast': `🌀 ${nickname} froze every enemy with an EMP!`,
    };
    this.toast(toasts[action] ?? '');
  }

  /** Teacher: everyone gets bonus cash (applied on each device). */
  public bonusDrop(cash: number): void {
    this.events.push({ k: 'bonus', cash });
    this.toast(`🎁 Bonus drop! Everyone gets $${cash}`);
  }

  /** Teacher: every tank but the teacher's stands still. */
  public freezeClass(seconds: number): void {
    this.events.push({ k: 'freeze', seconds });
    this.toast(`❄️ Class frozen for ${seconds} seconds!`);
  }

  public hasTurret(): boolean {
    return this.turret !== null;
  }

  public enemiesLeft(): number {
    return this.total - this.spawned + this.enemies.length;
  }

  public getBase(): { x: number; y: number; hp: number; maxHp: number } {
    return { ...this.layout.base, hp: this.baseHp, maxHp: BASE_MAX_HP };
  }

  // --- Simulation -------------------------------------------------------------

  public update(dt: number, paused: boolean): void {
    if (paused || this.baseLost) {
      return;
    }
    this.time += dt;
    this.flow.update(this.layout.base);
    this.updatePlayers();
    this.updateSpawns(dt);
    this.updateEnemies(dt);
    this.updateTurret(dt);
    this.updateBullets(dt);
    if (this.fortressUntil > 0 && this.time > this.fortressUntil) {
      this.fortressUntil = 0;
      this.rebuildRing(BASE_BRICK, STEEL);
    }
    if (!this.stageCleared && this.spawned >= this.total && this.enemies.length === 0) {
      this.stageCleared = true;
      this.toast(`🏆 Stage ${this.stage} cleared!`);
    }
  }

  private updatePlayers(): void {
    this.players.forEach((tank) => {
      if (!tank.alive && this.time >= tank.respawnAt) {
        const spawn = this.layout.playerSpawns[tank.slot % this.layout.playerSpawns.length];
        tank.x = spawn.x;
        tank.y = spawn.y;
        tank.hp = PLAYER_MAX_HP;
        tank.shield = 0;
        tank.alive = true;
        tank.life += 1;
        tank.protectedUntil = this.time + SPAWN_PROTECTION_SECONDS;
        tank.lastPoseAt = this.time;
      }
    });
  }

  private updateSpawns(dt: number): void {
    const alive = this.enemies.length;
    const cap = Math.min(14, 3 + Math.ceil(this.activePlayers() * 1.5) + Math.floor(this.stage / 6));
    this.spawnIn -= dt;
    if (this.spawned >= this.total || alive >= cap || this.spawnIn > 0) {
      return;
    }
    const gap = Math.max(0.7, 2.4 - this.stage * 0.03) * this.balance.spawnGapFactor;
    this.spawnIn = gap;

    if (this.spawned % this.waveSize === 0) {
      this.wave += 1;
      const waves = Math.ceil(this.total / this.waveSize);
      const boss = this.bossStage && this.wave === waves;
      this.events.push({ k: 'wave', n: this.wave, total: waves, boss });
      this.onEvent({ k: 'wave', n: this.wave, total: waves, boss });
    }

    const kind = this.pickKind();
    const def = ENEMIES[kind];
    // The spawn point farthest from every player keeps spawns fair
    const spawns = this.layout.enemySpawns;
    const spawn = spawns[(this.spawned * 3 + this.stage) % spawns.length];
    const hp = Math.ceil(def.hp * (1 + this.stage / 40));
    this.enemies.push({
      id: this.nextId++,
      kind,
      gold: kind === 'fast' && Math.random() < 0.25,
      x: spawn.x,
      y: spawn.y,
      a: Math.atan2(this.layout.base.y - spawn.y, this.layout.base.x - spawn.x),
      t: 0,
      hp,
      maxHp: hp,
      fireIn: 1 + Math.random(),
      thinkIn: 0,
      target: null,
      targetIsPlayer: false,
      stuck: 0,
      wobble: Math.random() * Math.PI * 2,
    });
    this.spawned += 1;
    this.events.push({ k: 'boom', x: Math.round(spawn.x), y: Math.round(spawn.y), big: false });
  }

  private pickKind(): EnemyKind {
    if (this.bossStage && this.spawned === this.total - 1) {
      return 'boss';
    }
    const roll = Math.random();
    const s = this.stage;
    if (roll < Math.min(0.3, 0.05 + s * 0.012)) return 'armor';
    if (roll < Math.min(0.55, 0.15 + s * 0.02)) return 'power';
    if (roll < 0.75) return 'fast';
    return 'basic';
  }

  private updateEnemies(dt: number): void {
    const frozen = this.time < this.frozenUntil;
    const base = this.layout.base;
    this.enemies.forEach((enemy) => {
      if (frozen) {
        return;
      }
      const def = ENEMIES[enemy.kind];
      enemy.thinkIn -= dt;
      if (enemy.thinkIn <= 0) {
        enemy.thinkIn = 0.25 + Math.random() * 0.1;
        this.pickTarget(enemy, def.sight);
      }

      // Move: down the flow field toward the base, unless engaging a player
      const engaging =
        enemy.targetIsPlayer &&
        enemy.target !== null &&
        Math.hypot(enemy.target.x - enemy.x, enemy.target.y - enemy.y) < 150;
      const step = this.flow.nextStep(enemy.x, enemy.y);
      let goal = step;
      if (Math.hypot(base.x - enemy.x, base.y - enemy.y) < 70) {
        goal = null;
      }
      const speed = def.speed * this.balance.enemySpeedFactor;
      if (goal !== null && !engaging) {
        const want = Math.atan2(goal.y - enemy.y, goal.x - enemy.x) + Math.sin(this.time + enemy.wobble) * 0.15;
        enemy.a = turnToward(enemy.a, want, 5 * dt);
        const facing = Math.abs(angleDiff(enemy.a, want)) < 0.7;
        if (facing) {
          const before = { x: enemy.x, y: enemy.y };
          const pos = moveCircle(
            this.map,
            enemy,
            Math.cos(enemy.a) * speed * dt,
            Math.sin(enemy.a) * speed * dt,
            def.radius,
          );
          enemy.x = pos.x;
          enemy.y = pos.y;
          const moved = Math.hypot(pos.x - before.x, pos.y - before.y);
          enemy.stuck = moved < speed * dt * 0.3 ? enemy.stuck + dt : Math.max(0, enemy.stuck - dt);
        }
      }

      // Aim: the target, else a brick in the way, else straight ahead
      let aim = enemy.a;
      let wantsFire = false;
      if (enemy.target !== null) {
        aim = Math.atan2(enemy.target.y - enemy.y, enemy.target.x - enemy.x);
        wantsFire = true;
      } else if (this.brickAhead(enemy) || enemy.stuck > 0.4) {
        wantsFire = true;
      }
      enemy.t = turnToward(enemy.t, aim, 6 * dt);
      enemy.fireIn -= dt;
      if (wantsFire && enemy.fireIn <= 0 && Math.abs(angleDiff(enemy.t, aim)) < 0.25) {
        // Shelling the base is slower than a duel, so defenders have time to react
        const atBase = enemy.target === this.layout.base;
        enemy.fireIn = def.fireGap * (atBase ? 2 : 1) * (0.8 + Math.random() * 0.4);
        this.enemyFire(enemy);
      }
    });

    // Keep tanks apart (enemies from each other and from players)
    for (let i = 0; i < this.enemies.length; i += 1) {
      const a = this.enemies[i];
      const ra = ENEMIES[a.kind].radius;
      for (let j = i + 1; j < this.enemies.length; j += 1) {
        const b = this.enemies[j];
        separate(a, b, ra + ENEMIES[b.kind].radius, 0.5);
      }
      this.players.forEach((tank) => {
        if (tank.alive) {
          separate(a, tank, ra + TANK_RADIUS, 1);
        }
      });
      const pos = moveCircle(this.map, a, 0, 0, ra);
      a.x = pos.x;
      a.y = pos.y;
    }
  }

  private pickTarget(enemy: Enemy, sight: number): void {
    let best: Point | null = null;
    let bestDistance = sight;
    this.players.forEach((tank) => {
      if (!tank.alive || tank.thinking) {
        return;
      }
      const distance = Math.hypot(tank.x - enemy.x, tank.y - enemy.y);
      if (distance < bestDistance && this.map.clearShot(enemy, tank)) {
        best = tank;
        bestDistance = distance;
      }
    });
    if (best !== null) {
      enemy.target = best;
      enemy.targetIsPlayer = true;
      return;
    }
    const base = this.layout.base;
    if (Math.hypot(base.x - enemy.x, base.y - enemy.y) < 220 && this.map.clearShot(enemy, base)) {
      enemy.target = base;
    } else if (this.turret && Math.hypot(this.turret.x - enemy.x, this.turret.y - enemy.y) < 260) {
      enemy.target = this.turret;
    } else {
      enemy.target = null;
    }
    enemy.targetIsPlayer = false;
  }

  private brickAhead(enemy: Enemy): boolean {
    for (let d = 16; d <= 40; d += 8) {
      const value = this.map.at(enemy.x + Math.cos(enemy.a) * d, enemy.y + Math.sin(enemy.a) * d);
      if (value === BRICK || value === BASE_BRICK) {
        return true;
      }
      if (value === STEEL) {
        return false;
      }
    }
    return false;
  }

  private enemyFire(enemy: Enemy): void {
    const def = ENEMIES[enemy.kind];
    const angles = enemy.kind === 'boss' ? [-0.2, 0, 0.2] : [0];
    angles.forEach((da) => {
      const a = enemy.t + da;
      this.bullets.push({
        id: this.nextId++,
        x: enemy.x + Math.cos(enemy.t) * (def.radius + 8),
        y: enemy.y + Math.sin(enemy.t) * (def.radius + 8),
        vx: Math.cos(a) * def.bulletSpeed,
        vy: Math.sin(a) * def.bulletSpeed,
        slot: -1,
        playerId: null,
        shot: 0,
        damage: Math.round(this.balance.hitDamage * def.damage),
        big: enemy.kind === 'boss' || enemy.kind === 'power',
        breaksSteel: false,
        ttl: BULLET_TTL * 1.3,
      });
    });
  }

  private updateTurret(dt: number): void {
    const turret = this.turret;
    if (turret === null) {
      return;
    }
    if (this.time > turret.until) {
      this.turret = null;
      return;
    }
    let best: Enemy | null = null;
    let bestDistance = 380;
    this.enemies.forEach((enemy) => {
      const distance = Math.hypot(enemy.x - turret.x, enemy.y - turret.y);
      if (distance < bestDistance && this.map.clearShot(turret, enemy)) {
        best = enemy;
        bestDistance = distance;
      }
    });
    turret.fireIn -= dt;
    if (best === null) {
      return;
    }
    const target: Enemy = best;
    turret.a = Math.atan2(target.y - turret.y, target.x - turret.x);
    if (turret.fireIn <= 0) {
      turret.fireIn = 0.6;
      this.bullets.push({
        id: this.nextId++,
        x: turret.x + Math.cos(turret.a) * 18,
        y: turret.y + Math.sin(turret.a) * 18,
        vx: Math.cos(turret.a) * 520,
        vy: Math.sin(turret.a) * 520,
        slot: -2,
        playerId: null,
        shot: 0,
        damage: 1,
        big: false,
        breaksSteel: false,
        ttl: BULLET_TTL,
      });
    }
  }

  private updateBullets(dt: number): void {
    const survivors: Bullet[] = [];
    for (const bullet of this.bullets) {
      if (this.stepBullet(bullet, dt)) {
        survivors.push(bullet);
      }
    }
    this.bullets = survivors;
  }

  /** Moves one bullet; false when it hit something or expired. */
  private stepBullet(bullet: Bullet, dt: number): boolean {
    bullet.ttl -= dt;
    if (bullet.ttl <= 0) {
      return false;
    }
    const steps = Math.max(1, Math.ceil((Math.hypot(bullet.vx, bullet.vy) * dt) / 6));
    const radius = bullet.big ? BULLET_RADIUS + 2 : BULLET_RADIUS;
    for (let i = 0; i < steps; i += 1) {
      bullet.x += (bullet.vx * dt) / steps;
      bullet.y += (bullet.vy * dt) / steps;
      if (bullet.x < 0 || bullet.y < 0 || bullet.x > this.map.width || bullet.y > this.map.height) {
        return false;
      }

      // Walls
      const value = this.map.at(bullet.x, bullet.y);
      const friendly = bullet.slot !== -1;
      if (value === BASE_BRICK && friendly) {
        // Players shoot over their own base walls
      } else if (blocksShot(value)) {
        this.hitWall(bullet);
        return false;
      }

      if (friendly) {
        for (const enemy of this.enemies) {
          const r = ENEMIES[enemy.kind].radius + radius;
          if (Math.abs(enemy.x - bullet.x) < r && Math.abs(enemy.y - bullet.y) < r &&
            Math.hypot(enemy.x - bullet.x, enemy.y - bullet.y) < r) {
            this.hitEnemy(enemy, bullet);
            return false;
          }
        }
      } else {
        const base = this.layout.base;
        if (Math.hypot(base.x - bullet.x, base.y - bullet.y) < BASE_RADIUS + radius) {
          this.hitBase();
          return false;
        }
        for (const tank of this.players.values()) {
          if (!tank.alive) continue;
          if (Math.hypot(tank.x - bullet.x, tank.y - bullet.y) < TANK_RADIUS + radius) {
            this.hitPlayer(tank, bullet);
            return false;
          }
        }
      }
    }
    return true;
  }

  private hitWall(bullet: Bullet): void {
    const speed = Math.hypot(bullet.vx, bullet.vy) || 1;
    const dirX = bullet.vx / speed;
    const dirY = bullet.vy / speed;
    // Bricks break in a 2-cell strip across the shot (like the classic game)
    const sideX = -dirY;
    const sideY = dirX;
    const reach = bullet.big ? 12 : 7;
    const points = [0, -reach, reach].map((offset) => ({
      x: bullet.x + sideX * offset,
      y: bullet.y + sideY * offset,
    }));
    points.forEach((point) => {
      const col = Math.floor(point.x / CELL);
      const row = Math.floor(point.y / CELL);
      const value = this.map.get(col, row);
      const breakable =
        value === BRICK ||
        (value === BASE_BRICK && bullet.slot === -1) ||
        (value === STEEL && bullet.breaksSteel && !this.isRingCell(col, row));
      if (breakable) {
        this.setCell(col, row, EMPTY);
      }
    });
    this.events.push({ k: 'boom', x: Math.round(bullet.x), y: Math.round(bullet.y), big: false });
  }

  private hitEnemy(enemy: Enemy, bullet: Bullet): void {
    enemy.hp -= bullet.damage;
    this.events.push({ k: 'hit', x: Math.round(enemy.x), y: Math.round(enemy.y), slot: -1, dmg: bullet.damage });
    if (enemy.hp > 0) {
      return;
    }
    this.enemies = this.enemies.filter((other) => other !== enemy);
    const x = Math.round(enemy.x);
    const y = Math.round(enemy.y);
    this.events.push({ k: 'boom', x, y, big: true });
    const shooter = bullet.playerId ? this.players.get(bullet.playerId) : undefined;
    if (shooter !== undefined) {
      shooter.kills += 1;
      const event: ArenaEvent = { k: 'kill', slot: shooter.slot, gold: enemy.gold, boss: enemy.kind === 'boss', x, y };
      this.events.push(event);
      this.onEvent(event);
    }
  }

  private hitPlayer(tank: PlayerTank, bullet: Bullet): void {
    if (tank.thinking || this.time < tank.protectedUntil) {
      this.events.push({ k: 'boom', x: Math.round(bullet.x), y: Math.round(bullet.y), big: false });
      return;
    }
    let damage = bullet.damage * (tank.loadout.heavyArmor ? 0.7 : 1);
    const absorbed = Math.min(tank.shield, damage);
    tank.shield -= absorbed;
    damage -= absorbed;
    tank.hp = Math.max(0, tank.hp - Math.round(damage));
    const hit: ArenaEvent = { k: 'hit', x: Math.round(tank.x), y: Math.round(tank.y), slot: tank.slot, dmg: Math.round(bullet.damage) };
    this.events.push(hit);
    this.onEvent(hit);
    if (tank.hp > 0) {
      return;
    }
    tank.alive = false;
    tank.respawnAt = this.time + RESPAWN_SECONDS;
    const x = Math.round(tank.x);
    const y = Math.round(tank.y);
    this.events.push({ k: 'boom', x, y, big: true });
    const ko: ArenaEvent = { k: 'ko', slot: tank.slot, x, y };
    this.events.push(ko);
    this.onEvent(ko);
    this.toast(`💥 ${tank.nickname} was knocked out! Back in ${RESPAWN_SECONDS} s`);
  }

  private hitBase(): void {
    if (this.invulnerableBase) {
      return;
    }
    this.baseHp = Math.max(0, this.baseHp - 1);
    const event: ArenaEvent = { k: 'baseHit', hp: this.baseHp };
    this.events.push(event);
    this.onEvent(event);
    if (this.baseHp === 0 && !this.baseLost) {
      this.baseLost = true;
      const base = this.layout.base;
      this.events.push({ k: 'boom', x: base.x, y: base.y, big: true });
      this.events.push({ k: 'baseLost' });
      this.onEvent({ k: 'baseLost' });
    }
  }

  // --- Map edits ------------------------------------------------------------

  private setCell(col: number, row: number, value: number): void {
    if (this.map.get(col, row) === value) {
      return;
    }
    this.map.set(col, row, value);
    this.map.version += 1;
    this.changedCells.push(row * this.map.cols + col);
  }

  private isRingCell(col: number, row: number): boolean {
    const cx = this.map.cols / 2;
    const cy = this.map.rows / 2;
    const inOuter = col >= cx - 5 && col < cx + 5 && row >= cy - 5 && row < cy + 5;
    const inInner = col >= cx - 3 && col < cx + 3 && row >= cy - 3 && row < cy + 3;
    return inOuter && !inInner;
  }

  /** Base ring back to full (bricks or steel); `only` limits which cells. */
  private rebuildRing(value: number, only?: number): void {
    const cx = this.map.cols / 2;
    const cy = this.map.rows / 2;
    for (let row = cy - 5; row < cy + 5; row += 1) {
      for (let col = cx - 5; col < cx + 5; col += 1) {
        if (!this.isRingCell(col, row)) continue;
        if (only !== undefined && this.map.get(col, row) !== only) continue;
        // Never build on top of a tank standing in the ring
        const x = col * CELL + CELL / 2;
        const y = row * CELL + CELL / 2;
        const occupied = [...this.players.values()].some(
          (tank) => tank.alive && Math.hypot(tank.x - x, tank.y - y) < TANK_RADIUS + 10,
        );
        if (!occupied) {
          this.setCell(col, row, value);
        }
      }
    }
  }

  // --- Snapshot ---------------------------------------------------------------

  public snapshot(): ArenaSnapshot {
    this.seq += 1;
    const tanks: ArenaTankRow[] = [];
    this.players.forEach((tank) => {
      tanks.push([
        tank.id,
        tank.slot,
        Math.round(tank.x),
        Math.round(tank.y),
        round2(tank.a),
        round2(tank.t),
        tank.hp,
        Math.round(tank.shield),
        tank.alive ? 1 : 0,
        tank.life,
        tank.kills,
        tank.thinking ? 1 : 0,
        tank.moving ? 1 : 0,
        tank.skin,
        tank.trail,
        tank.nickname,
      ]);
    });
    const enemies: ArenaEnemyRow[] = this.enemies.map((enemy) => [
      enemy.id,
      Math.round(enemy.x),
      Math.round(enemy.y),
      round2(enemy.a),
      round2(enemy.t),
      enemy.kind,
      Math.round((enemy.hp / enemy.maxHp) * 100),
      enemy.gold ? 1 : 0,
    ]);
    const bullets: ArenaBulletRow[] = this.bullets.map((bullet) => [
      bullet.id,
      Math.round(bullet.x),
      Math.round(bullet.y),
      Math.round(bullet.vx),
      Math.round(bullet.vy),
      bullet.slot,
      bullet.shot,
      bullet.big ? 1 : 0,
    ]);
    if (this.turret !== null) {
      // The turret travels as a pseudo-enemy row with kind "turret"
      enemies.push([0, Math.round(this.turret.x), Math.round(this.turret.y), 0, round2(this.turret.a), 'turret', 100, 0]);
    }

    const snap: ArenaSnapshot = {
      seq: this.seq,
      ht: Math.round(this.time * 1000),
      stage: this.stage,
      cols: this.map.cols,
      rows: this.map.rows,
      gv: this.map.version,
      base: this.getBase(),
      tanks,
      enemies,
      bullets,
      events: this.events,
      wave: this.wave > 0 ? { n: this.wave, total: Math.ceil(this.total / this.waveSize), boss: this.bossStage } : null,
      left: this.enemiesLeft(),
      frozen: Math.max(0, Math.round((this.frozenUntil - this.time) * 10) / 10),
    };
    if (this.seq === 1 || this.forceKeyframe || this.seq % SNAPSHOT_KEYFRAME_EVERY === 0) {
      this.forceKeyframe = false;
      snap.g = this.map.pack();
    } else if (this.changedCells.length > 0) {
      snap.gd = [];
      this.changedCells.forEach((index) => snap.gd?.push(index, cellChar(this.map.cells[index])));
    }
    this.changedCells = [];
    this.events = [];
    return snap;
  }

  // --- Helpers ----------------------------------------------------------------

  private freeSlot(): number {
    const used = new Set([...this.players.values()].map((tank) => tank.slot));
    for (let slot = 0; slot < COOP_MAX_TANKS; slot += 1) {
      if (!used.has(slot)) {
        return slot;
      }
    }
    return -1;
  }

  private removeWaiting(id: string): void {
    const index = this.waiting.indexOf(id);
    if (index >= 0) {
      this.waiting.splice(index, 1);
    }
  }

  private activePlayers(): number {
    let count = 0;
    this.players.forEach((tank) => {
      if (tank.disconnectedAt === null) count += 1;
    });
    return count;
  }

  private nearStation(tank: PlayerTank, kind: 'shield' | 'repair'): boolean {
    return this.layout.stations.some(
      (station) => station.kind === kind && Math.hypot(station.x - tank.x, station.y - tank.y) < STATION_RADIUS + 20,
    );
  }

  private toast(text: string): void {
    if (text === '') {
      return;
    }
    const event: ArenaEvent = { k: 'toast', text };
    this.events.push(event);
    this.onEvent(event);
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function angleDiff(a: number, b: number): number {
  let diff = (b - a) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

// Pushes `a` (and `b` by `share`) apart when two circles overlap
function separate(a: Point, b: Point, minDistance: number, shareA: number): void {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const distance = Math.hypot(dx, dy) || 0.01;
  if (distance >= minDistance) {
    return;
  }
  const push = minDistance - distance;
  a.x += (dx / distance) * push * shareA;
  a.y += (dy / distance) * push * shareA;
  if (shareA < 1) {
    b.x -= (dx / distance) * push * (1 - shareA);
    b.y -= (dy / distance) * push * (1 - shareA);
  }
}

export { blocksTank };
