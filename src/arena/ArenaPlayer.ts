import type { GameUpdateArgs } from '../game';
import type { PlayerEconomy } from '../gimkit-economy';
import { lockerStore } from '../cosmetics/LockerStore';
import type { ArenaEvent, ArenaInput, ArenaShot, ArenaSnapshot, CoopAction } from '../live/protocol';
import { ARENA_INPUT_MS } from '../live/protocol';
import { outOfResourceText } from '../ui/outOfAmmo';

import { moveCircle, turnToward } from './ArenaMap';
import type { ControlFrame } from './ArenaControls';
import {
  BODY_TURN_RATE,
  BOSS_BOUNTY,
  GOLD_BOUNTY,
  KILL_CASH,
  playerSpeed,
  REPAIR,
  SHIELD_CAN,
  shotBullets,
  STATION_RADIUS,
  weaponFor,
} from './ArenaRules';
import type { ArenaView, LocalPose } from './ArenaView';
import { sfx } from './sfx';

/**
 * One person playing in the arena on this device (a student, or the
 * teacher on the host). Drives its own tank at 60fps with no network delay
 * and reports the pose and shots; the host owns damage and knockouts.
 */
export class ArenaPlayer {
  public readonly id: string;
  private readonly args: GameUpdateArgs;
  private readonly economy: PlayerEconomy;
  private readonly view: ArenaView;
  private readonly send: (input: ArenaInput) => void;
  private readonly sendAction: (action: CoopAction) => void;

  private pose: LocalPose;
  private life = 0;
  private hp = 0;
  private shield = 0;
  private seated = false;
  private shotSeq = 0;
  private pendingShots: ArenaShot[] = [];
  private cooldown = 0;
  private sinceSent = 0;
  private frozenUntil = 0;
  private lastToast = -Infinity;
  private station: 'shield' | 'repair' | null = null;

  constructor(
    id: string,
    args: GameUpdateArgs,
    economy: PlayerEconomy,
    view: ArenaView,
    send: (input: ArenaInput) => void,
    sendAction: (action: CoopAction) => void,
  ) {
    this.id = id;
    this.args = args;
    this.economy = economy;
    this.view = view;
    this.send = send;
    this.sendAction = sendAction;
    this.pose = { id, x: 0, y: 0, a: 0, t: 0, moving: false, alive: false };
  }

  public getPose(): LocalPose | null {
    return this.seated ? this.pose : null;
  }

  public isFrozen(): boolean {
    return performance.now() < this.frozenUntil;
  }

  /** The host's view of this tank: respawns, HP/Shield, knockouts. */
  public sync(snap: ArenaSnapshot): void {
    const row = snap.tanks.find((tank) => tank[0] === this.id);
    if (row === undefined) {
      this.seated = false;
      this.pose.alive = false;
      return;
    }
    this.view.mySlot = row[1];
    this.seated = true;
    this.hp = row[6];
    this.shield = row[7];
    const alive = row[8] === 1;
    const life = row[9];
    if (life !== this.life || (alive && !this.pose.alive)) {
      // First sight or respawn: start from the host's pose
      this.life = life;
      this.pose.x = row[2];
      this.pose.y = row[3];
      this.pose.a = row[4];
      this.pose.t = row[5];
    } else if (alive && Math.hypot(row[2] - this.pose.x, row[3] - this.pose.y) > 160) {
      // The host refused our pose (e.g. a wall it has and we didn't yet)
      this.pose.x = row[2];
      this.pose.y = row[3];
    }
    this.pose.alive = alive;
  }

  public applyEvents(events: ArenaEvent[]): void {
    events.forEach((event) => {
      if (event.k === 'kill' && event.slot === this.view.mySlot) {
        const cash = KILL_CASH + (event.gold ? GOLD_BOUNTY : 0) + (event.boss ? BOSS_BOUNTY : 0);
        this.economy.earn(cash);
        this.view.floatText(event.x, event.y - 18, `+$${cash}`, '#facc15');
        sfx.cash();
      } else if (event.k === 'ko' && event.slot === this.view.mySlot) {
        this.view.addShake(12);
      } else if (event.k === 'freeze' && this.id !== 'host-local') {
        this.frozenUntil = performance.now() + event.seconds * 1000;
      } else if (event.k === 'bonus') {
        this.grantBonus(event.cash);
      }
    });
  }

  public grantBonus(cash: number): void {
    this.economy.earn(cash);
    this.args.hud.popupAtStat(0, 'cash', `+$${cash}`, 'cash');
    sfx.cash();
  }

  public update(dt: number, frame: ControlFrame): void {
    const { overlayGate } = this.args;
    const thinking = !overlayGate.isFree();
    const canAct = this.seated && this.pose.alive && !thinking;
    const pose = this.pose;
    const loadout = this.economy.loadout;

    // Drive (any angle); the hull turns smoothly toward the drive direction
    const crawl = this.economy.isOutOfFuel();
    let mx = canAct && !this.isFrozen() ? frame.mx : 0;
    let my = canAct && !this.isFrozen() ? frame.my : 0;
    pose.moving = mx !== 0 || my !== 0;
    if (pose.moving && this.view.map !== null) {
      const speed = playerSpeed(loadout, crawl);
      const next = moveCircle(this.view.map, pose, mx * speed * dt, my * speed * dt);
      pose.x = next.x;
      pose.y = next.y;
      pose.a = turnToward(pose.a, Math.atan2(my, mx), BODY_TURN_RATE * dt);
      if (!crawl) {
        this.economy.consumeMovement(dt);
      }
    }

    // Aim: stick / finger angle, else the mouse, else straight ahead
    let aim: number | null = frame.aimAngle;
    if (aim === null && !this.touchMode) {
      const mouse = this.mouseWorld();
      if (mouse !== null) {
        aim = Math.atan2(mouse.y - pose.y, mouse.x - pose.x);
      }
    }
    if (frame.autoFire) {
      aim = this.nearestEnemyAngle() ?? aim ?? pose.a;
    }
    if (canAct && aim !== null) {
      pose.t = aim;
    } else if (canAct && pose.moving) {
      pose.t = turnToward(pose.t, pose.a, BODY_TURN_RATE * dt);
    }

    // Fire
    this.cooldown -= dt;
    if (canAct && !this.isFrozen() && (frame.firing || frame.autoFire) && this.cooldown <= 0) {
      this.fire();
    }

    // Stations next to the base
    this.updateStation(canAct, frame.use);

    // Report the pose 20 times a second (at once when there are shots)
    this.sinceSent += dt * 1000;
    if (this.seated && (this.sinceSent >= ARENA_INPUT_MS || this.pendingShots.length > 0)) {
      this.sinceSent = 0;
      this.send({
        x: Math.round(pose.x * 10) / 10,
        y: Math.round(pose.y * 10) / 10,
        a: Math.round(pose.a * 100) / 100,
        t: Math.round(pose.t * 100) / 100,
        mv: pose.moving,
        l: this.life,
        th: thinking,
        sh: this.pendingShots,
        lo: { weaponTier: loadout.weaponTier, speedBoost: loadout.speedBoost, heavyArmor: loadout.heavyArmor },
        sk: lockerStore.getEquippedSkin(),
        tr: lockerStore.getEquippedTrail(),
      });
      this.pendingShots = [];
    }
  }

  public mouseWorld(): { x: number; y: number } | null {
    const mouse = this.touchMode ? null : this.controlsMouse;
    return mouse ? this.view.clientToWorld(mouse.x, mouse.y) : null;
  }

  // Set by the scene from ArenaControls each frame
  public controlsMouse: { x: number; y: number } | null = null;
  public touchMode = false;

  private fire(): void {
    if (this.economy.getShells() === 0) {
      this.toastOnce(outOfResourceText('shells'));
      return;
    }
    if (!this.economy.tryFire()) {
      return;
    }
    const weapon = weaponFor(this.economy.loadout);
    this.cooldown = weapon.cooldown;
    this.shotSeq += 1;
    this.pendingShots.push({ s: this.shotSeq, a: Math.round(this.pose.t * 1000) / 1000 });
    shotBullets(weapon, this.pose.x, this.pose.y, this.pose.t).forEach((spawn) =>
      this.view.addLocalShot(spawn.x, spawn.y, spawn.vx, spawn.vy, weapon.big),
    );
    sfx.shoot(weapon.big);
    this.view.addShake(1.2);
  }

  private nearestEnemyAngle(): number | null {
    let best: number | null = null;
    let bestDistance = 520;
    this.view.getEnemies().forEach((enemy) => {
      if (enemy.kind === 'turret') return;
      const distance = Math.hypot(enemy.x - this.pose.x, enemy.y - this.pose.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = Math.atan2(enemy.y - this.pose.y, enemy.x - this.pose.x);
      }
    });
    return best;
  }

  private updateStation(canAct: boolean, use: boolean): void {
    const { hud } = this.args;
    const near = canAct
      ? this.view.stations.find((s) => Math.hypot(s.x - this.pose.x, s.y - this.pose.y) < STATION_RADIUS) ?? null
      : null;
    const kind = near?.kind ?? null;
    if (kind !== this.station) {
      this.station = kind;
      const touch = this.touchMode;
      const key = touch ? 'Tap' : 'Press E';
      hud.setPrompt(
        kind === 'shield'
          ? `[${key}] Shield Can ($${SHIELD_CAN.price}) → +${SHIELD_CAN.shield} Shield`
          : kind === 'repair'
            ? `[${key}] Repair ($${REPAIR.price}) → full HP`
            : null,
      );
    }
    if (use) {
      this.useStation();
    }
  }

  /** E key or a tap on the station prompt. */
  public useStation(): void {
    const kind = this.station;
    if (kind === null) return;
    const price = kind === 'shield' ? SHIELD_CAN.price : REPAIR.price;
    if (kind === 'repair' && this.hp >= 100) {
      this.toastOnce('Already at full HP');
      return;
    }
    if (!this.economy.cash.spend(price)) {
      this.toastOnce(`Need $${price}: answer questions to earn cash ⚡`);
      return;
    }
    this.sendAction(kind === 'shield' ? 'shield-can' : 'repair');
    sfx.power();
    this.view.floatText(this.pose.x, this.pose.y - 30, kind === 'shield' ? '+Shield' : 'Repaired!', kind === 'shield' ? '#60a5fa' : '#22c55e');
  }

  private toastOnce(text: string): void {
    const now = performance.now();
    if (now - this.lastToast < 2000) return;
    this.lastToast = now;
    this.args.hud.toast(text);
  }

  /** Cash, fuel, shells, HP + Shield, timer and out-of-resource warning. */
  public renderHud(): void {
    const { hud, liveSession, overlayGate } = this.args;
    hud.render(0, {
      cash: this.economy.cash.getBalance(),
      fuel: this.economy.getFuel() / this.economy.getMaxFuel(),
      shells: this.economy.getShells(),
      streak: this.economy.getStreak(),
      hp: this.pose.alive ? this.hp : 0,
      armor: this.pose.alive ? this.shield : 0,
    });
    const remaining = liveSession.getRemainingMs();
    if (remaining !== null) {
      const rank = liveSession.getRank();
      hud.setTimer(remaining / 1000, rank ? ` · #${rank.rank}/${rank.of}` : '');
    }
    let alert: string = null;
    if (this.economy.isOutOfFuel()) {
      alert = outOfResourceText('fuel');
    } else if (this.economy.getShells() === 0) {
      alert = outOfResourceText('shells');
    }
    hud.setAlert(overlayGate.isFree() && this.seated ? alert : null);
  }
}
