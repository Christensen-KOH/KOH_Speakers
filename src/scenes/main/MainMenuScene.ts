import { ArenaHost } from '../../arena/ArenaHost';
import { buildArenaLayout } from '../../arena/ArenaMap';
import { ArenaView } from '../../arena/ArenaView';
import { GameUpdateArgs } from '../../game';
import { MapConfig } from '../../map';

import { GameScene } from '../GameScene';
import { GameSceneType } from '../GameSceneType';

import './title.css';

interface TitleAction {
  label: string;
  hint?: string;
  icon: string;
  go: () => void;
}

/**
 * TankKit title screen: a live arena battle plays behind the menu
 * (attract mode), with big buttons for every way to play.
 */
export class MainMenuScene extends GameScene {
  private args: GameUpdateArgs;
  private overlay: HTMLDivElement;
  private backdrop: HTMLDivElement;
  private view: ArenaView | null = null;
  private demo: ArenaHost | null = null;
  private sinceSnapshot = 0;
  private turretIn = 0;
  private orbit = 0;
  private leaving = false;
  private pendingMap: ((config: MapConfig) => void) | null = null;

  protected setup(args: GameUpdateArgs): void {
    this.args = args;
    const { mapLoader, inputManager, session } = args;
    // Restore source for maps to default
    mapLoader.restoreDefaultReader();
    inputManager.unlisten();
    session.setSeenIntro(true);

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'tk-title-backdrop';
    document.body.prepend(this.backdrop);
    this.view = new ArenaView(this.backdrop, null);

    this.overlay = this.buildMenu();
    document.body.append(this.overlay);
    window.addEventListener('keydown', this.onKey);
    window.setTimeout(() => (this.overlay.querySelector('.tk-title-btn') as HTMLElement | null)?.focus(), 50);

    this.loadDemo();
  }

  // --- Menu -------------------------------------------------------------------

  private buildMenu(): HTMLDivElement {
    const go = (type: GameSceneType, params?: object) => () => this.leave(type, params);
    const primary: TitleAction[] = [
      { icon: '▶', label: 'Play Solo', hint: 'Defend the base, answer questions, upgrade your tank', go: go(GameSceneType.ArenaSolo) },
      { icon: '🎓', label: 'Host a Class', hint: 'Live co-op for the whole class with a join code', go: go(GameSceneType.LiveHost) },
      { icon: '📱', label: 'Join a Class', hint: 'Enter your teacher’s 6-digit code', go: go(GameSceneType.LiveJoin) },
    ];
    const secondary: TitleAction[] = [
      { icon: '👥', label: '2 Players', go: go(GameSceneType.MainHost, { players: 2 }) },
      { icon: '🕹', label: 'Classic Mode', go: go(GameSceneType.MainHost, { players: 1 }) },
      { icon: '📚', label: 'More Modes', go: go(GameSceneType.ModesMenu) },
      { icon: '🧱', label: 'Map Builder', go: go(GameSceneType.EditorMenu) },
      { icon: '⚙', label: 'Settings', go: go(GameSceneType.SettingsMenu) },
      { icon: 'ℹ', label: 'About', go: go(GameSceneType.MainAbout) },
    ];

    const overlay = document.createElement('div');
    overlay.className = 'tk-title';
    const panel = document.createElement('div');
    panel.className = 'tk-title-panel';

    const logo = document.createElement('h1');
    logo.className = 'tk-title-logo';
    logo.innerHTML = '<span class="tk-title-logo-mark" aria-hidden="true"></span><span>TANK<b>KIT</b></span>';
    const tagline = document.createElement('p');
    tagline.className = 'tk-title-tagline';
    tagline.textContent = 'Learn English. Upgrade your tank. Defend the base together.';

    const main = document.createElement('div');
    main.className = 'tk-title-main';
    primary.forEach((action, index) => main.append(this.button(action, index === 0 ? 'is-hero' : '')));

    const more = document.createElement('div');
    more.className = 'tk-title-more';
    secondary.forEach((action) => more.append(this.button(action, 'is-small')));

    const footer = document.createElement('p');
    footer.className = 'tk-title-footer';
    footer.textContent = 'WASD drive · mouse aim · click fire · Q questions — or play with touch and gamepads';

    panel.append(logo, tagline, main, more, footer);
    overlay.append(panel);
    return overlay;
  }

  private button(action: TitleAction, variant: string): HTMLButtonElement {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = `tk-title-btn ${variant}`;
    const icon = document.createElement('span');
    icon.className = 'tk-title-btn-icon';
    icon.textContent = action.icon;
    const text = document.createElement('span');
    text.className = 'tk-title-btn-text';
    const label = document.createElement('strong');
    label.textContent = action.label;
    text.append(label);
    if (action.hint) {
      const hint = document.createElement('small');
      hint.textContent = action.hint;
      text.append(hint);
    }
    node.append(icon, text);
    node.addEventListener('click', action.go);
    return node;
  }

  // Arrow keys move between buttons; Enter / Space press them (native)
  private onKey = (event: KeyboardEvent): void => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
      return;
    }
    const buttons = [...this.overlay.querySelectorAll<HTMLButtonElement>('.tk-title-btn')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const next = index < 0 ? 0 : (index + step + buttons.length) % buttons.length;
    buttons[next].focus();
    event.preventDefault();
  };

  private leave(type: GameSceneType, params?: object): void {
    if (this.leaving) return;
    this.leaving = true;
    window.removeEventListener('keydown', this.onKey);
    if (this.pendingMap !== null) {
      this.args.mapLoader.loaded.removeListener(this.pendingMap);
      this.pendingMap = null;
    }
    this.view?.destroy();
    this.view = null;
    this.demo = null;
    this.backdrop.remove();
    this.overlay.remove();
    this.args.inputManager.listen();
    this.navigator.push(type, params);
  }

  // --- Attract mode -------------------------------------------------------------

  private loadDemo(): void {
    const { mapLoader } = this.args;
    const count = Math.max(1, mapLoader.getItemsCount());
    const stage = 1 + Math.floor(Math.random() * Math.min(count, 24));
    this.pendingMap = (config: MapConfig) => {
      this.pendingMap = null;
      if (this.leaving || this.view === null) return;
      const host = new ArenaHost(buildArenaLayout(config, stage), Math.max(stage, 12), {
        hitDamage: 20,
        enemySpeedFactor: 1,
        enemyCountFactor: 2,
        spawnGapFactor: 0.6,
      });
      host.invulnerableBase = true;
      this.demo = host;
      this.view.stations = host.layout.stations;
      this.turretIn = 0;
    };
    mapLoader.loaded.addListenerOnce(this.pendingMap);
    mapLoader.loadAsync(stage);
  }

  protected update(args: GameUpdateArgs): void {
    const view = this.view;
    if (view === null || this.leaving) return;
    const dt = Math.min(0.05, args.deltaTime);
    const demo = this.demo;
    if (demo !== null) {
      this.turretIn -= dt;
      if (this.turretIn <= 0) {
        this.turretIn = 40;
        demo.applyAction('auto-turret', 'demo', 'Demo');
      }
      demo.update(dt, false);
      this.sinceSnapshot += dt * 1000;
      if (this.sinceSnapshot >= 50) {
        this.sinceSnapshot = 0;
        const snap = demo.snapshot();
        snap.events = snap.events.filter((event) => event.k === 'boom' || event.k === 'hit');
        view.pushSnapshot(snap);
      }
      if (demo.stageCleared) {
        this.demo = null;
        this.loadDemo();
      }
      // Slow orbit around the base
      this.orbit += dt * 0.08;
      const base = demo.layout.base;
      view.demoFocus = { x: base.x + Math.cos(this.orbit) * 260, y: base.y + Math.sin(this.orbit) * 160 };
    }
    view.render(dt, null, null);
  }
}
