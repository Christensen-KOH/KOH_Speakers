import { Timer } from '../core';
import { GameState, GameUpdateArgs } from '../game';
import { SHOP_ACTIONS } from '../coop/shopActions';
import { ShopItemId } from '../gimkit-economy';
import { MapConfig } from '../map';
import { MatchOutcome, UNLIMITED_LIVES } from '../match';
import { GameScene } from '../scenes/GameScene';
import { GameSceneType } from '../scenes/GameSceneType';
import {
  clampStartStage,
  ENEMY_SPEED_FACTORS,
  loadStudioSettings,
  SPAWN_GAP_FACTORS,
} from '../studio/StudioSettings';
import { ARENA_SNAPSHOT_MS } from '../live/protocol';

import { ArenaHost } from './ArenaHost';
import { buildArenaLayout } from './ArenaMap';
import { ArenaSession } from './ArenaSession';

const SOLO_ID = 'solo';
const STAGE_BREAK = 3;
const GAME_OVER_DELAY = 2.5;

/**
 * Solo play on the arena: the same battlefield as a live class, simulated
 * on this device. The Hub (questions + shop) pauses the battle.
 */
export class ArenaSoloScene extends GameScene {
  private args: GameUpdateArgs;
  private host: ArenaHost | null = null;
  private arena: ArenaSession | null = null;
  private readonly stageTimer = new Timer();
  private readonly endTimer = new Timer();
  private pendingStage: number | null = null;
  private stageBreakArmed = false;
  private sinceSnapshotMs = 0;
  private knockouts = 0;
  private paused = false;
  private pauseButton: HTMLButtonElement;
  private pauseMenu: HTMLDivElement;
  private done = false;
  private readonly onKey = (event: KeyboardEvent): void => {
    if ((event.key === 'Escape' || event.key.toLowerCase() === 'p') && !event.repeat) {
      if (this.args.overlayGate.isFree()) {
        this.setPaused(!this.paused);
      }
    }
  };

  protected setup(args: GameUpdateArgs): void {
    this.args = args;
    const { session, mapLoader, inputManager, uiRoot } = args;
    inputManager.unlisten();

    session.reset();
    session.setMultiplayer(false);
    const stage = clampStartStage(loadStudioSettings(), mapLoader.getItemsCount());
    // Fires economy/match setup (shells, cash, Teacher Studio rules)
    session.start(stage, mapLoader.getItemsCount());

    // Discreet pause in the top bar, never on the battlefield
    this.pauseButton = document.createElement('button');
    this.pauseButton.type = 'button';
    this.pauseButton.className = 'tk-topbar-btn';
    this.pauseButton.textContent = '⏸';
    this.pauseButton.title = 'Pause (Esc)';
    this.pauseButton.setAttribute('aria-label', 'Pause');
    this.pauseButton.addEventListener('click', () => {
      this.pauseButton.blur();
      this.setPaused(!this.paused);
    });
    uiRoot.getTopBar().getSlot().append(this.pauseButton);

    this.pauseMenu = document.createElement('div');
    this.pauseMenu.className = 'tk-arena-pause';
    this.pauseMenu.hidden = true;
    const card = document.createElement('div');
    card.className = 'tk-arena-pause-card';
    const title = document.createElement('h2');
    title.textContent = 'Paused';
    const tips = document.createElement('p');
    tips.textContent = 'WASD drive · mouse aims · click fires · Q answers questions · M map';
    const resume = this.menuButton('▶ Resume', 'is-primary', () => this.setPaused(false));
    const quit = this.menuButton('Quit to title', '', () => this.finish(MatchOutcome.GameOver, true));
    card.append(title, tips, resume, quit);
    this.pauseMenu.append(card);
    document.body.append(this.pauseMenu);
    window.addEventListener('keydown', this.onKey);

    this.stageTimer.done.addListener(() => {
      if (this.pendingStage !== null) {
        const next = this.pendingStage;
        this.pendingStage = null;
        this.loadStage(next);
      }
    });
    this.endTimer.done.addListener(() => this.finish(MatchOutcome.GameOver));

    this.loadStage(stage);
  }

  private menuButton(text: string, extra: string, onClick: () => void): HTMLButtonElement {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = `tk-arena-pause-btn ${extra}`;
    node.textContent = text;
    node.addEventListener('click', onClick);
    return node;
  }

  private setPaused(paused: boolean): void {
    if (this.done) return;
    this.paused = paused;
    this.pauseMenu.hidden = !paused;
    this.pauseButton.textContent = paused ? '▶' : '⏸';
    if (paused) {
      (this.pauseMenu.querySelector('.is-primary') as HTMLElement | null)?.focus();
    }
  }

  protected update(args: GameUpdateArgs): void {
    if (this.done) return;
    this.stageTimer.update(args.deltaTime);
    this.endTimer.update(args.deltaTime);
    const host = this.host;
    if (host === null || this.arena === null) {
      return;
    }
    args.gameState.set(GameState.Playing);
    // Questions, shop or the pause menu open: the battle waits
    const hold = this.paused || !args.overlayGate.isFree();
    const dt = Math.min(0.05, args.deltaTime);
    host.update(dt, hold);
    this.sinceSnapshotMs += dt * 1000;
    if (!hold && this.sinceSnapshotMs >= ARENA_SNAPSHOT_MS) {
      this.sinceSnapshotMs = 0;
      this.arena.receive(host.snapshot());
    }
    this.arena.update(hold ? 0 : args.deltaTime);

    if (host.stageCleared && !this.stageBreakArmed) {
      this.stageBreakArmed = true;
      this.pendingStage = (host.stage % args.mapLoader.getItemsCount()) + 1;
      this.stageTimer.reset(STAGE_BREAK);
      args.hud.toast(`🏆 Stage ${host.stage} cleared! Next stage in ${STAGE_BREAK} s`, 3000);
    }
    if (host.baseLost && !this.stageBreakArmed) {
      this.stageBreakArmed = true;
      this.endTimer.reset(GAME_OVER_DELAY);
    }
  }

  private loadStage(stage: number): void {
    const { mapLoader } = this.args;
    const handleLoaded = (mapConfig: MapConfig): void => {
      mapLoader.error.removeListener(handleError);
      if (!this.done) this.startStage(mapConfig, stage);
    };
    const handleError = (): void => {
      mapLoader.loaded.removeListener(handleLoaded);
      this.loadStage((stage % mapLoader.getItemsCount()) + 1);
    };
    mapLoader.loaded.addListenerOnce(handleLoaded);
    mapLoader.error.addListenerOnce(handleError);
    mapLoader.loadAsync(stage);
  }

  private startStage(mapConfig: MapConfig, stage: number): void {
    const studio = loadStudioSettings();
    const previous = this.host;
    const host = new ArenaHost(buildArenaLayout(mapConfig, stage), stage, {
      hitDamage: Math.round(100 / Math.max(1, studio.startingHp)),
      enemySpeedFactor: ENEMY_SPEED_FACTORS[studio.enemySpeed],
      enemyCountFactor: studio.enemyCountMultiplier,
      spawnGapFactor: SPAWN_GAP_FACTORS[studio.enemySpeed],
    });
    host.onEvent = (event) => {
      if (event.k === 'kill' && event.slot === 0) {
        this.args.match.addKnockout(0);
      } else if (event.k === 'ko' && event.slot === 0) {
        this.loseLife();
      }
    };
    if (previous !== null) {
      host.adoptPlayers(previous);
      this.args.session.activateNextLevel();
    } else {
      host.syncRoster([{ id: SOLO_ID, nickname: 'Player 1', connected: true }], Date.now());
    }
    this.host = host;
    this.stageBreakArmed = false;
    this.sinceSnapshotMs = ARENA_SNAPSHOT_MS;

    if (this.arena === null) {
      this.arena = new ArenaSession(this.args, {
        playerId: SOLO_ID,
        send: (input) => this.host?.applyInput(SOLO_ID, input),
        sendAction: (action) => this.host?.applyAction(action, SOLO_ID, 'You'),
        hasTurret: () => this.host?.hasTurret() ?? false,
      });
      // Shop gadgets act on the arena
      this.args.shopController.purchased.addListener(this.handlePurchase);
    }
    this.arena.view.stations = host.layout.stations;
  }

  private handlePurchase = ({ item }: { item: { id: ShopItemId } }): void => {
    const action = SHOP_ACTIONS[item.id];
    if (action !== undefined) {
      this.host?.applyAction(action, SOLO_ID, 'You');
    }
  };

  // Lives: Host Options "Starting lives" (1/3/10/unlimited)
  private loseLife(): void {
    const lives = this.args.match.getSettings().startLives;
    this.knockouts += 1;
    if (lives === UNLIMITED_LIVES) {
      return;
    }
    const left = lives - this.knockouts;
    if (left <= 0) {
      this.args.hud.toast('💀 Out of lives!', 3000);
      this.stageBreakArmed = true;
      this.endTimer.reset(GAME_OVER_DELAY);
    } else {
      this.args.hud.toast(`❤️ ${left} ${left === 1 ? 'life' : 'lives'} left`, 2500);
    }
  }

  private finish(outcome: MatchOutcome, toTitle = false): void {
    if (this.done) return;
    this.done = true;
    const { match, shopController, inputManager } = this.args;
    shopController.purchased.removeListener(this.handlePurchase);
    window.removeEventListener('keydown', this.onKey);
    this.arena?.destroy();
    this.arena = null;
    this.pauseButton.remove();
    this.pauseMenu.remove();
    this.args.collisionSystem.reset();
    inputManager.listen();
    if (toTitle) {
      this.navigator.clearAndPush(GameSceneType.MainMenu);
      return;
    }
    match.setOutcome(outcome);
    this.navigator.clearAndPush(GameSceneType.MatchReport);
  }
}
