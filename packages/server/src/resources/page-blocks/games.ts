import type { PageBlock, PageButton } from "@prism/page-protocol";
import type { Locale } from "../../notices.js";
import type { Game, GameState } from "../games.js";
import type { PageInput } from "../page.js";
import type { Translate } from "../page-text.js";
import { pageUi } from "../page-ui.js";

/** What the running game takes by card and coin; a game that is not known takes both. */
export function takesCardAndCoin(input: PageInput): { card: boolean; coin: boolean } {
  const typed = input.games?.running?.controls === "text";
  return { card: input.capabilities.card && !typed, coin: input.capabilities.coin && !typed };
}

/** Typing into the running game. Ids carry the program, so what was typed for one game is never sent into the next. */
export function typingBlocks(input: PageInput, t: Translate): PageBlock[] {
  const game = input.games?.running;
  if (game?.controls !== "text") return [];
  const needsLocation = input.geo.machine;
  const field = `game-text:${game.name}`;
  const key = (id: "enter" | "escape", label: string) =>
    pageUi.button(`game-key-${id}:${game.name}`, label, "game.key", { payload: { gameKey: id, program: game.name }, needsLocation });
  return [pageUi.section(`game-typing:${game.name}`, [
    pageUi.text("game-text-title", t("输入文字")),
    pageUi.input(field, {
      name: "text", placeholder: t("输入昵称或其他文字"), required: true, maxLength: 100,
      helperText: t("先在机台上选中输入框，再发送文字。"),
    }),
    pageUi.button(`game-text-send:${game.name}`, t("发送到机台"), "game.text", {
      style: "primary", collect: [field], payload: { program: game.name }, needsLocation,
    }),
    pageUi.row("game-keys", [key("enter", t("确认")), key("escape", t("返回"))]),
  ])];
}

const abilities = (game: Game, input: PageInput, t: Translate) => (game.controls === "text"
  ? [t("文字输入")]
  : [input.capabilities.card ? t("刷卡") : null, input.capabilities.coin ? t("投币") : null]
).filter(Boolean).join(" · ");

/**
 * The game switcher: a capsule naming what runs, listing what this player may
 * start. Switching is not something to push, so it stands at the end of the page,
 * and is left out when there is nothing to switch to.
 */
export function gamePicker(input: PageInput, t: Translate): PageButton | null {
  const games: GameState | null | undefined = input.games;
  if (!games?.ready || !games.others.length) return null;
  const { running, runningStartable, program } = games;
  const say = (zh: string, en: string) => (input.locale === ("en" satisfies Locale) ? en : zh);
  const closes = (next: Game) => {
    if (!program) return say(`机台将启动「${next.title}」。`, `The machine will start ${next.title}.`);
    if (!running) return say("机台上正在运行的程序会被关闭。", "What is running on the machine will be closed.");
    const closed = say(`机台上的「${running.title}」会被关闭。`, `${running.title} will be closed.`);
    return runningStartable ? closed
      : `${closed}${say(`切走后你无法再切回「${running.title}」。`, ` You will not be able to switch back to ${running.title}.`)}`;
  };
  return pageUi.button("game", running?.title ?? t("选择游戏"), "game.switch", {
    icon: "game",
    style: "capsule",
    hideDuringCapture: true,
    needsLocation: input.geo.machine,
    // What the player saw running, so a switch is not made on stale news.
    payload: { program: program ?? "" },
    menu: {
      title: t("切换游戏"),
      field: "game",
      ...(running ? { selected: running.name } : {}),
      options: [
        ...(running ? [{ value: running.name, label: running.title, detail: abilities(running, input, t) }] : []),
        ...games.others.map((game) => ({
          value: game.name, label: game.title, detail: abilities(game, input, t),
          confirm: {
            title: say(`切换到「${game.title}」？`, `Switch to ${game.title}?`),
            body: closes(game),
            confirmLabel: t("切换"),
            cancelLabel: t("取消"),
          },
        })),
      ],
    },
  });
}
