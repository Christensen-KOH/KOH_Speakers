import { ArenaSession } from '../arena/ArenaSession';
import { GameUpdateArgs } from '../game';
import { ArenaSnapshot } from '../live/protocol';
import { MatchOutcome } from '../match';
import { GameScene } from '../scenes/GameScene';
import { GameSceneType } from '../scenes/GameSceneType';
import { SHOP_ACTIONS } from './shopActions';

/**
 * A student's view of the live class arena: their own tank moves on this
 * device at 60fps, everything else comes from the teacher's host.
 */
export class CoopClientScene extends GameScene {
  private args: GameUpdateArgs;
  private arena: ArenaSession;
  private spectate: HTMLDivElement;
  private baseLost = false;
  private done = false;
  private readonly unsubscribers: (() => void)[] = [];

  protected setup(args: GameUpdateArgs): void {
    this.args = args;
    const { liveSession, shopController, uiRoot } = args;
    this.arena = new ArenaSession(args, {
      playerId: liveSession.getPlayerId() ?? '',
      send: (input) => liveSession.sendArenaInput(input),
      sendAction: (action) => liveSession.sendCoopAction(action),
      hasTurret: () => this.arena.view.latest()?.enemies.some((row) => row[5] === 'turret') ?? false,
    });

    this.spectate = document.createElement('div');
    this.spectate.className = 'tk-spectate tk-glass';
    this.spectate.textContent =
      'The battlefield is full (8 tanks). Keep answering questions: you get a tank as soon as a spot opens.';
    this.spectate.hidden = true;
    uiRoot.getLayer().append(this.spectate);

    this.unsubscribers.push(
      liveSession.arenaSnapshot.addListener(this.handleSnapshot),
      liveSession.roomChanged.addListener((room) => {
        if (room.status === 'ended') {
          this.finish(this.baseLost ? MatchOutcome.GameOver : MatchOutcome.TimeUp);
        }
      }),
      liveSession.removed.addListener(() => this.finish(MatchOutcome.GameOver)),
      shopController.purchased.addListener(({ item }) => {
        const action = SHOP_ACTIONS[item.id];
        if (action !== undefined) {
          liveSession.sendCoopAction(action);
        }
      }),
    );
  }

  protected update(args: GameUpdateArgs): void {
    if (!this.done) {
      this.arena.update(args.deltaTime);
    }
  }

  private handleSnapshot = (snap: ArenaSnapshot): void => {
    if (this.done) {
      return;
    }
    this.arena.receive(snap);
    const myId = this.args.liveSession.getPlayerId();
    this.spectate.hidden = snap.tanks.some((row) => row[0] === myId);
    if (snap.stage > this.args.session.getLevelNumber()) {
      this.args.session.activateNextLevel();
    }
    if (snap.events.some((event) => event.k === 'baseLost')) {
      this.baseLost = true;
    }
  };

  private finish(outcome: MatchOutcome): void {
    if (this.done) {
      return;
    }
    this.done = true;
    const { match } = this.args;
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.arena.destroy();
    this.spectate.remove();
    match.setOutcome(outcome);
    this.args.collisionSystem.reset();
    this.navigator.clearAndPush(GameSceneType.MatchReport);
  }
}
