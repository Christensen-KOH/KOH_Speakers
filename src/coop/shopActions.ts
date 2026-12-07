import { ShopItemId } from '../gimkit-economy';
import type { CoopAction } from '../live/protocol';

/** Shop items that act on the shared battlefield (sent to the host). */
export const SHOP_ACTIONS: Partial<Record<ShopItemId, CoopAction>> = {
  [ShopItemId.BrickBuilder]: 'brick-builder',
  [ShopItemId.SteelFortress]: 'steel-fortress',
  [ShopItemId.AutoTurret]: 'auto-turret',
  [ShopItemId.EmpBlast]: 'emp-blast',
};
