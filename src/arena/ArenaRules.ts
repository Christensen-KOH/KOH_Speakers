import type { CoopLoadout } from '../live/protocol';

// Player tanks
export const PLAYER_MAX_HP = 100;
export const PLAYER_MAX_SHIELD = 50;
export const PLAYER_SPEED = 150; // px/s
export const SPEED_BOOST = 1.3;
export const CRAWL_FACTOR = 0.45;
export const BODY_TURN_RATE = 9; // rad/s
export const RESPAWN_SECONDS = 3;
export const SPAWN_PROTECTION_SECONDS = 2;

export const SHIELD_CAN = { price: 20, shield: 25 };
export const REPAIR = { price: 15 };
export const STATION_RADIUS = 56;

export const BASE_MAX_HP = 30;
export const BASE_RADIUS = 24;
export const BULLET_RADIUS = 4;
export const BULLET_TTL = 1.6;

export function playerSpeed(loadout: CoopLoadout, crawl: boolean): number {
  return PLAYER_SPEED * (loadout.speedBoost ? SPEED_BOOST : 1) * (crawl ? CRAWL_FACTOR : 1);
}

export interface WeaponDef {
  name: string;
  cooldown: number; // seconds between shots (fire held)
  speed: number;
  damage: number;
  big: boolean;
  // Bullets per shot: angle offsets (rad) and sideways offsets (px).
  pattern: { da: number; side: number }[];
  breaksSteel: boolean;
}

// weaponTier 0..3: Cannon, Twin Blaster, Plasma Cannon, Scatter Shot
export const WEAPONS: WeaponDef[] = [
  { name: 'Cannon', cooldown: 0.34, speed: 560, damage: 1, big: false, pattern: [{ da: 0, side: 0 }], breaksSteel: false },
  {
    name: 'Twin Blaster',
    cooldown: 0.3,
    speed: 600,
    damage: 1,
    big: false,
    pattern: [
      { da: 0, side: -6 },
      { da: 0, side: 6 },
    ],
    breaksSteel: false,
  },
  { name: 'Plasma Cannon', cooldown: 0.42, speed: 520, damage: 3, big: true, pattern: [{ da: 0, side: 0 }], breaksSteel: true },
  {
    name: 'Scatter Shot',
    cooldown: 0.4,
    speed: 540,
    damage: 2,
    big: true,
    pattern: [
      { da: -0.22, side: 0 },
      { da: 0, side: 0 },
      { da: 0.22, side: 0 },
    ],
    breaksSteel: false,
  },
];

export function weaponFor(loadout: CoopLoadout): WeaponDef {
  return WEAPONS[Math.max(0, Math.min(WEAPONS.length - 1, loadout.weaponTier))];
}

export interface BulletSpawn {
  x: number;
  y: number;
  vx: number;
  vy: number;
  k: number;
}

/** Where the bullets of one trigger pull start and fly (same on every device). */
export function shotBullets(weapon: WeaponDef, x: number, y: number, angle: number): BulletSpawn[] {
  const muzzle = 22;
  return weapon.pattern.map(({ da, side }, k) => {
    const a = angle + da;
    const sx = -Math.sin(angle) * side;
    const sy = Math.cos(angle) * side;
    return {
      x: x + Math.cos(angle) * muzzle + sx,
      y: y + Math.sin(angle) * muzzle + sy,
      vx: Math.cos(a) * weapon.speed,
      vy: Math.sin(a) * weapon.speed,
      k,
    };
  });
}

// Enemies
export type EnemyKind = 'basic' | 'fast' | 'power' | 'armor' | 'boss';

export interface EnemyDef {
  hp: number;
  speed: number;
  fireGap: number;
  bulletSpeed: number;
  damage: number; // multiplier on the stage's hit damage
  radius: number;
  sight: number;
}

export const ENEMIES: Record<EnemyKind, EnemyDef> = {
  basic: { hp: 2, speed: 70, fireGap: 1.7, bulletSpeed: 280, damage: 1, radius: 13, sight: 320 },
  fast: { hp: 1, speed: 125, fireGap: 1.9, bulletSpeed: 320, damage: 1, radius: 12, sight: 300 },
  power: { hp: 3, speed: 78, fireGap: 1.1, bulletSpeed: 400, damage: 1.5, radius: 13, sight: 360 },
  armor: { hp: 7, speed: 56, fireGap: 1.4, bulletSpeed: 300, damage: 1, radius: 15, sight: 320 },
  boss: { hp: 40, speed: 46, fireGap: 0.75, bulletSpeed: 330, damage: 1.5, radius: 22, sight: 420 },
};

export const GOLD_BOUNTY = 75;
export const BOSS_BOUNTY = 200;
export const KILL_CASH = 5;
