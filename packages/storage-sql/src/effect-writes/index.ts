import { billingWrites } from "./billing";
import { memberWrites } from "./members";
import { playerWrites } from "./players";
import { resourceWrites } from "./resources";
import type { CustomWrite, CustomWriteName } from "./types";
import { walletWrites } from "./wallet";

export * from "./types";
export { configRefusals, configRows } from "./setup";

// A name a declaration asks for and nobody provides does not compile here; one provided that none asks for does not
// compile where it is written.
export const customWrites: { [Name in CustomWriteName]: CustomWrite<Name> } =
  { ...playerWrites, ...walletWrites, ...billingWrites, ...resourceWrites, ...memberWrites };
