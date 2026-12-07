import type { GameUpdateArgs } from '../game';
import type { ArenaInput, ArenaSnapshot, CoopAction } from '../live/protocol';

import { ArenaControls } from './ArenaControls';
import { ArenaPlayer } from './ArenaPlayer';
import { ArenaView } from './ArenaView';
import { sfx } from './sfx';

import './arena.css';

export interface ArenaSessionOptions {
  playerId: string;
  send: (input: ArenaInput) => void;
  sendAction: (action: CoopAction) => void;
  hasTurret: () => boolean;
}

/**
 * Everything one device needs to play the arena: full-screen canvas,
 * controls, the local player, HUD wiring. Snapshots go in through
 * `receive`; `update` runs every frame.
 */
export class ArenaSession {
  public readonly view: ArenaView;
  public readonly controls: ArenaControls;
  public readonly player: ArenaPlayer;
  private readonly args: GameUpdateArgs;
  private readonly unsubscribers: (() => void)[] = [];
  private lastStage = 0;

  constructor(args: GameUpdateArgs, options: ArenaSessionOptions) {
    this.args = args;
    const { hud, overlayGate, uiRoot, economy } = args;
    const host = document.createElement('div');
    host.className = 'tk-arena';
    uiRoot.getLayer().prepend(host);
    this.controls = new ArenaControls(host);
    this.view = new ArenaView(host, this.controls);
    this.view.myId = options.playerId;
    this.player = new ArenaPlayer(
      options.playerId,
      args,
      economy.getPlayer(0),
      this.view,
      options.send,
      options.sendAction,
    );

    // The old battlefield's touch layer must not sit on top of the arena
    args.controls.setSuspended(true);
    document.documentElement.classList.add('tk-arena-on');

    hud.show(1);
    overlayGate.attachLevel({
      canOpen: () => !this.player.isFrozen(),
      isInSafeZone: () => false,
      hasTurret: options.hasTurret,
      playerCount: () => 1,
    });
    this.unsubscribers.push(hud.promptActivated.addListener(() => this.player.useStation()));
    if (import.meta.env.DEV) {
      // Dev-only handle for the two-player test (scripts/live-two-player.mjs)
      (window as unknown as { __arena?: ArenaSession }).__arena = this;
    }
  }

  public receive(snap: ArenaSnapshot): void {
    const { hud } = this.args;
    this.view.pushSnapshot(snap);
    this.player.sync(snap);
    this.player.applyEvents(snap.events);
    hud.setEnemiesLeft(snap.left);
    if (snap.stage !== this.lastStage) {
      this.lastStage = snap.stage;
      hud.toast(`⚔️ Stage ${snap.stage}: defend the base!`, 3000);
    }
    snap.events.forEach((event) => {
      if (event.k === 'toast') {
        hud.toast(event.text, 3500);
      } else if (event.k === 'wave') {
        hud.setWave(event.n, event.total, event.boss);
        hud.toast(event.boss ? `👑 Boss wave ${event.n}/${event.total}!` : `🌊 Wave ${event.n}/${event.total}`, 2200);
        sfx.wave();
      } else if (event.k === 'baseHit' && event.hp <= 4 && event.hp > 0) {
        hud.toast(`⚠️ The base is under attack! (${event.hp} HP left)`, 2000);
      } else if (event.k === 'baseLost') {
        hud.toast('💥 The base has fallen!', 4000);
      } else if (event.k === 'freeze' && this.player.id !== 'host-local') {
        hud.toast(`❄️ Frozen for ${event.seconds} s`, 2000);
      }
    });
  }

  public update(dt: number): void {
    const { overlayGate } = this.args;
    this.controls.setEnabled(overlayGate.isFree());
    const frame = this.controls.read();
    if (frame.toggleMap) {
      this.view.mapMode = !this.view.mapMode;
    }
    this.player.controlsMouse = this.controls.mouse;
    this.player.touchMode = this.controls.mode === 'touch';
    this.player.update(dt, frame);
    this.view.render(dt, this.player.getPose(), this.player.mouseWorld());
    this.player.renderHud();
  }

  public destroy(): void {
    const { overlayGate, hud, controls } = this.args;
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    overlayGate.detachLevel();
    hud.setPrompt(null);
    hud.hide();
    controls.setSuspended(false);
    document.documentElement.classList.remove('tk-arena-on');
    this.controls.destroy();
    this.view.canvas.parentElement?.remove();
  }
}
