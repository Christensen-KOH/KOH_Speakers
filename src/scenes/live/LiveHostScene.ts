import { Timer } from '../../core';
import { ArenaHost, ArenaRosterEntry } from '../../arena/ArenaHost';
import { buildArenaLayout } from '../../arena/ArenaMap';
import { ArenaSession } from '../../arena/ArenaSession';
import { BackgroundTicker } from '../../coop/BackgroundTicker';
import { SHOP_ACTIONS } from '../../coop/shopActions';
import { GameState, GameUpdateArgs } from '../../game';
import { SceneMenuTitle } from '../../gameObjects';
import { InputManager } from '../../input';
import { LiveRoomState, LiveSession } from '../../live';
import { ARENA_SNAPSHOT_MS } from '../../live/protocol';
import { MapConfig } from '../../map';
import { resetGameBalance } from '../../match/GameBalance';
import {
  clampStartStage,
  ENEMY_SPEED_FACTORS,
  loadStudioSettings,
  SPAWN_GAP_FACTORS,
} from '../../studio/StudioSettings';
import { cardsFromKit } from '../../studio/flashcards';
import { FlashcardViewer } from '../../ui/FlashcardViewer';
import { HostPill } from '../../ui/HostPill';
import { LiveHostPanel } from '../../ui/LiveHostPanel';

import { GameScene } from '../GameScene';
import { GameSceneType } from '../GameSceneType';

// The teacher's own tank in the arena.
const HOST_PLAYER_ID = 'host-local';

// Pause between a cleared stage and the next one, and after the base falls.
const STAGE_BREAK = 3;
const BASE_LOST_DELAY = 3;
// What the teacher's action buttons do.
const FREEZE_SECONDS = 8;
const BONUS_CASH = 100;

/**
 * Teacher's live class (MODES → HOST LIVE CLASS). Runs the one shared co-op
 * battlefield while the game plays, broadcasts it to students and shows it
 * on this screen (the projector view). The teacher is a full player: own
 * tank, HUD, ⚡ Hub (questions and upgrades), cash and ammo, with the host
 * actions tucked into the [ 👑 Host ] pill in the top bar.
 */
export class LiveHostScene extends GameScene {
  private panel: LiveHostPanel;
  private hostPill: HostPill;
  private inputManager: InputManager;
  private live: LiveSession;
  private updateArgs: GameUpdateArgs;
  private title: SceneMenuTitle;
  private flashcards: { overlay: HTMLElement; viewer: FlashcardViewer } | null = null;
  private host: ArenaHost | null = null;
  private arena: ArenaSession | null = null;
  private loadingStage = false;
  private sinceSnapshotMs = 0;
  private readonly stageTimer = new Timer();
  private pendingStage: number | null = null;
  private stageBreakArmed = false;
  private readonly unsubscribers: (() => void)[] = [];
  private ticker: BackgroundTicker;

  protected setup(updateArgs: GameUpdateArgs): void {
    const { inputManager, kitLibrary, liveSession, uiRoot } = updateArgs;
    this.updateArgs = updateArgs;

    this.title = new SceneMenuTitle('LIVE CLASS');
    this.root.add(this.title);

    this.inputManager = inputManager;
    this.inputManager.unlisten();
    this.live = liveSession;

    this.panel = new LiveHostPanel(uiRoot.getLayer(), liveSession, kitLibrary);
    this.panel.setSlotLookup(() => null);
    this.panel.exitRequested.addListener(this.handleExit);

    this.hostPill = new HostPill(uiRoot.getTopBar().getSlot(), {
      freeze: () => this.host?.freezeClass(FREEZE_SECONDS),
      bonus: () => {
        this.host?.bonusDrop(BONUS_CASH);
      },
      details: () => this.panel.showDetails(),
      flashcard: () => this.toggleFlashcards(),
      end: () => {
        if (window.confirm('End the game for everyone?')) {
          this.live.endGame();
        }
      },
    });

    this.stageTimer.done.addListener(() => {
      if (this.pendingStage !== null) {
        const stage = this.pendingStage;
        this.pendingStage = null;
        this.loadStage(stage);
      }
    });

    this.unsubscribers.push(
      liveSession.roomChanged.addListener(this.handleRoom),
      liveSession.arenaInput.addListener(({ playerId, input }) => {
        this.host?.applyInput(playerId, input);
      }),
      liveSession.coopAction.addListener(({ playerId, nickname, action }) => {
        this.host?.applyAction(action, playerId, nickname);
      }),
      // The teacher's own shop purchases build on the shared arena too
      updateArgs.shopController.purchased.addListener(({ item }) => {
        const action = SHOP_ACTIONS[item.id];
        if (action !== undefined) {
          this.host?.applyAction(action, HOST_PLAYER_ID, 'Teacher');
        }
      }),
    );

    // Keeps the arena running for students if the teacher hides this window
    this.ticker = new BackgroundTicker(33, (deltaTime) => this.simulate(deltaTime));

    // Resuming a game that is already running (teacher reloaded the page)
    const room = liveSession.getRoom();
    if (room !== null) {
      this.handleRoom(room);
    }
  }

  protected update(updateArgs: GameUpdateArgs): void {
    this.ticker.markFrame();
    this.stageTimer.update(updateArgs.deltaTime);
    if (this.host === null || this.arena === null) {
      super.update(updateArgs);
      return;
    }
    updateArgs.gameState.set(GameState.Playing);
    this.simulate(updateArgs.deltaTime);
    this.arena.update(updateArgs.deltaTime);
    this.hostPill.setTimer(this.formatRemaining());
  }

  /** One host step: world, then a snapshot every 50ms for everyone. */
  private simulate(deltaTime: number): void {
    const host = this.host;
    if (host === null) {
      return;
    }
    // Hidden window: the frame loop stalls, so the timer runs from here
    if (this.ticker.isStalled()) {
      this.stageTimer.update(deltaTime);
    }
    const dt = Math.min(0.05, deltaTime);
    host.update(dt, this.live.getRoom()?.status !== 'playing');
    this.sinceSnapshotMs += dt * 1000;
    if (this.sinceSnapshotMs >= ARENA_SNAPSHOT_MS) {
      this.sinceSnapshotMs = 0;
      const snap = host.snapshot();
      this.live.sendArenaSnapshot(snap);
      this.arena?.receive(snap);
    }

    if (host.stageCleared && !this.stageBreakArmed) {
      this.stageBreakArmed = true;
      this.pendingStage = this.nextStage(host.stage);
      this.stageTimer.reset(STAGE_BREAK);
    }
    if (host.baseLost && !this.stageBreakArmed) {
      this.stageBreakArmed = true;
      window.setTimeout(() => this.live.endGame(), BASE_LOST_DELAY * 1000);
    }
  }

  // Teacher's quick flashcard warm-up on the projector, mid-game
  private toggleFlashcards(): void {
    if (this.flashcards !== null) {
      this.closeFlashcards();
      return;
    }
    const kit = this.updateArgs.kitLibrary.getActive();
    const overlay = document.createElement('div');
    overlay.className = 'tk-fc-overlay';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tk-st-btn';
    close.textContent = '✕ Close flashcards';
    close.addEventListener('click', () => this.closeFlashcards());
    const viewer = new FlashcardViewer(cardsFromKit(kit));
    overlay.append(close, viewer.element);
    document.body.append(overlay);
    viewer.focus();
    this.flashcards = { overlay, viewer };
  }

  private closeFlashcards(): void {
    this.flashcards?.viewer.destroy();
    this.flashcards?.overlay.remove();
    this.flashcards = null;
  }

  private formatRemaining(): string {
    const remaining = this.live.getRemainingMs();
    if (remaining === null) {
      return '';
    }
    const total = Math.ceil(remaining / 1000);
    return `⏱ ${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  private roster(room: LiveRoomState): ArenaRosterEntry[] {
    return [
      { id: HOST_PLAYER_ID, nickname: 'Teacher', connected: true },
      ...room.players.map((player) => ({
        id: player.id,
        nickname: player.nickname,
        connected: player.connected,
      })),
    ];
  }

  private handleRoom = (room: LiveRoomState): void => {
    this.hostPill.setCode(room.code);
    this.hostPill.setVisible(room.status === 'playing');
    this.host?.syncRoster(this.roster(room), Date.now());

    if (room.status === 'playing' && this.host === null && !this.loadingStage) {
      const { session, mapLoader, match } = this.updateArgs;
      const studio = loadStudioSettings();
      match.setSettings({
        ...match.getSettings(),
        movementCostsFuel: room.settings.movementCostsFuel,
        startShells: room.settings.startShells,
        startCash: room.settings.startCash,
        rewardMultiplier: room.settings.rewardMultiplier,
      });
      session.reset();
      session.setMultiplayer(true);
      const startStage = clampStartStage(studio, mapLoader.getItemsCount());
      session.start(startStage, mapLoader.getItemsCount());
      this.loadStage(startStage);
    } else if (room.status !== 'playing' && (this.host !== null || this.loadingStage)) {
      this.stopBattle();
    }
  };

  private loadStage(stage: number): void {
    const { mapLoader } = this.updateArgs;
    this.loadingStage = true;
    const handleLoaded = (mapConfig: MapConfig): void => {
      mapLoader.error.removeListener(handleError);
      this.loadingStage = false;
      if (this.live.getRoom()?.status === 'playing') {
        this.startStage(mapConfig, stage);
      }
    };
    const handleError = (): void => {
      mapLoader.loaded.removeListener(handleLoaded);
      this.loadingStage = false;
      // Skip a broken map rather than stall the class
      this.loadStage(this.nextStage(stage));
    };
    mapLoader.loaded.addListenerOnce(handleLoaded);
    mapLoader.error.addListenerOnce(handleError);
    mapLoader.loadAsync(stage);
  }

  private startStage(mapConfig: MapConfig, stage: number): void {
    // Mark the title's area so the renderer erases it
    if (this.title.parent !== null) {
      this.title.dirtyPaintBox();
      this.title.removeSelf();
    }
    const studio = loadStudioSettings();
    const previous = this.host;
    const host = new ArenaHost(buildArenaLayout(mapConfig, stage), stage, {
      // Teacher Studio "starting HP" = hits a tank can take
      hitDamage: Math.round(100 / Math.max(1, studio.startingHp)),
      enemySpeedFactor: ENEMY_SPEED_FACTORS[studio.enemySpeed],
      enemyCountFactor: studio.enemyCountMultiplier,
      spawnGapFactor: SPAWN_GAP_FACTORS[studio.enemySpeed],
    });
    if (previous !== null) {
      host.adoptPlayers(previous);
      this.updateArgs.session.activateNextLevel();
    }
    const room = this.live.getRoom();
    if (room !== null) {
      host.syncRoster(this.roster(room), Date.now());
    }
    this.host = host;
    if (import.meta.env.DEV) {
      (window as unknown as { __arenaHost?: ArenaHost }).__arenaHost = host;
    }
    this.stageBreakArmed = false;
    this.sinceSnapshotMs = ARENA_SNAPSHOT_MS;

    if (this.arena === null) {
      this.arena = new ArenaSession(this.updateArgs, {
        playerId: HOST_PLAYER_ID,
        send: (input) => this.host?.applyInput(HOST_PLAYER_ID, input),
        sendAction: (action) => this.host?.applyAction(action, HOST_PLAYER_ID, 'Teacher'),
        hasTurret: () => this.host?.hasTurret() ?? false,
      });
    }
    this.arena.view.stations = host.layout.stations;
  }

  private nextStage(stage: number): number {
    const count = this.updateArgs.mapLoader.getItemsCount();
    return (stage % count) + 1;
  }

  private stopBattle(): void {
    this.arena?.destroy();
    this.arena = null;
    this.host = null;
    this.loadingStage = false;
    this.pendingStage = null;
    this.stageTimer.stop();
    this.updateArgs.collisionSystem.reset();
    if (this.title.parent === null) {
      this.title = new SceneMenuTitle('LIVE CLASS');
      this.root.add(this.title);
    }
  }

  private handleExit = (): void => {
    const room = this.live.getRoom();
    if (room !== null && room.status !== 'ended') {
      const leave = window.confirm(
        'Students are still connected. End the game for everyone and exit?',
      );
      if (!leave) {
        return;
      }
      this.live.endGame();
    }
    this.live.leave();
    this.stopBattle();
    resetGameBalance();

    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.ticker.destroy();
    this.hostPill.destroy();
    this.closeFlashcards();
    this.panel.destroy();
    this.inputManager.listen();
    this.navigator.clearAndPush(GameSceneType.MainMenu);
  };
}
