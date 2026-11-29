import { describe, expect, it } from "vitest";
import { HIDDEN_NIGHT_DEATH_CAUSE_BG, resolveNight, type PrivatePlayerForNight, type SubmittedNightAction } from "../night-resolver.js";

const players: PrivatePlayerForNight[] = [
  { userId: "civilian", role: "civilian", alive: true },
  { userId: "commissioner", role: "commissioner", alive: true },
  { userId: "don", role: "don", alive: true },
  { userId: "mafioso", role: "mafioso", alive: true },
  { userId: "werewolf", role: "werewolf", alive: true },
  { userId: "seer", role: "seer", alive: true },
  { userId: "witch", role: "witch", alive: true },
  { userId: "healer", role: "healer", alive: true },
  { userId: "doctor", role: "doctor", alive: true },
  { userId: "bodyguard", role: "bodyguard", alive: true },
  { userId: "roleblocker", role: "roleblocker", alive: true },
  { userId: "lawyer", role: "lawyer", alive: true },
  { userId: "vigilante", role: "vigilante", alive: true },
  { userId: "blacksmith", role: "blacksmith", alive: true },
  { userId: "priested", role: "ordinary_villager", alive: true, priestBlessed: true },
  { userId: "vampire", role: "vampire", alive: true },
  { userId: "jester", role: "jester", alive: true },
];

describe("resolveNight", () => {
  it("returns role and alignment checks without exposing them publicly", () => {
    const result = resolveNight(players, [
      action("commissioner", { kind: "check_alignment", targetUserId: "mafioso" }),
      action("don", { kind: "check_commissioner", targetUserId: "commissioner" }),
      action("seer", { kind: "check_role", targetUserId: "don" }),
    ]);

    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorUserId: "commissioner", targetUserId: "mafioso", isEvil: true }),
        expect.objectContaining({ actorUserId: "don", targetUserId: "commissioner", isCommissioner: true }),
        expect.objectContaining({ actorUserId: "seer", targetUserId: "don", isEvil: false }),
      ]),
    );
    expect(result.deaths).toEqual([]);
  });

  it("resolves witch heal after faction kill regardless of submission order", () => {
    const result = resolveNight(players, [
      action("witch", { kind: "witch_heal", targetUserId: "civilian" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "civilian" }),
      action("don", { kind: "faction_kill", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
  });

  it("does not let the Witch heal stop a Blacksmith sword kill", () => {
    const result = resolveNight(players, [
      action("blacksmith", {
        kind: "blacksmith_sword",
        receiverUserId: "vigilante",
        targetUserId: "civilian",
      }),
      action("witch", { kind: "witch_heal", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([
      { userId: "civilian", causeBg: "Падна от ковашкия меч." },
    ]);
    expect(result.preventedDeaths).toEqual([]);
  });

  it("heals a faction kill without erasing a concurrent Blacksmith sword kill", () => {
    const result = resolveNight(players, [
      action("blacksmith", {
        kind: "blacksmith_sword",
        receiverUserId: "vigilante",
        targetUserId: "civilian",
      }),
      action("don", { kind: "faction_kill", targetUserId: "civilian" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "civilian" }),
      action("lawyer", { kind: "faction_kill", targetUserId: "civilian" }),
      action("witch", { kind: "witch_heal", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([
      { userId: "civilian", causeBg: "Падна от ковашкия меч." },
    ]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечебната отвара спря нощна атака." },
    ]);
  });

  it.each([
    ["hunter-first", [
      action("vampire-hunter", { kind: "faction_kill", targetUserId: "civilian" }),
      action("witch", { kind: "witch_poison", targetUserId: "civilian" }),
    ]],
    ["poison-first", [
      action("witch", { kind: "witch_poison", targetUserId: "civilian" }),
      action("vampire-hunter", { kind: "faction_kill", targetUserId: "civilian" }),
    ]],
  ] as const)("preserves every lethal source when overlapping kills resolve (%s)", (_label, actions) => {
    const result = resolveNight([
      ...players,
      { userId: "vampire-hunter", role: "vampire_hunter", alive: true },
    ], [...actions]);

    expect(result.deaths).toEqual([{
      userId: "civilian",
      causeBg: "Падна от отровата на Вещицата. Падна от удара на Убиеца на вампири.",
    }]);
    expect(result.deathSources).toEqual(expect.arrayContaining([
      { userId: "civilian", sourceRole: "vampire_hunter" },
      { userId: "civilian", sourceRole: "witch" },
    ]));
  });

  it("requires a clear faction consensus for a night kill", () => {
    const result = resolveNight(players, [
      action("mafioso", { kind: "faction_kill", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
  });

  it("does not let a faction kill its own member", () => {
    const result = resolveNight(players, [
      action("don", { kind: "faction_kill", targetUserId: "mafioso" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "mafioso" }),
    ]);

    expect(result.deaths).toEqual([]);
  });

  it("does not kill anyone when faction votes tie", () => {
    const result = resolveNight(players, [
      action("don", { kind: "faction_kill", targetUserId: "civilian" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "commissioner" }),
    ]);

    expect(result.deaths).toEqual([]);
  });

  it("does not require a roleblocked faction member for kill consensus", () => {
    const result = resolveNight([
      { userId: "civilian", role: "civilian", alive: true },
      { userId: "don", role: "don", alive: true },
      { userId: "mafioso", role: "mafioso", alive: true },
      { userId: "roleblocker", role: "roleblocker", alive: true },
    ], [
      action("roleblocker", { kind: "roleblock", targetUserId: "don" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([
      { userId: "civilian", causeBg: "Падна от атаката на Мафията." },
    ]);
  });

  it("applies a unique faction kill and independent witch poison", () => {
    const result = resolveNight(players, [
      action("don", { kind: "faction_kill", targetUserId: "civilian" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "civilian" }),
      action("lawyer", { kind: "faction_kill", targetUserId: "civilian" }),
      action("witch", { kind: "witch_poison", targetUserId: "don" }),
    ]);

    expect(result.deaths).toEqual(
      expect.arrayContaining([
        { userId: "civilian", causeBg: "Падна от атаката на Мафията." },
        { userId: "don", causeBg: "Падна от отровата на Вещицата." },
      ]),
    );
  });

  it("resolves werewolf kills immediately and vampire bites as delayed deaths", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("vampire", { kind: "faction_kill", targetUserId: "commissioner" }),
    ]);

    expect(result.deaths).toEqual(
      expect.arrayContaining([
        { userId: "civilian", causeBg: "Падна от атаката на Върколаците." },
      ]),
    );
    expect(result.delayedDeaths).toEqual([{ userId: "commissioner", causeBg: "Падна от вампирското ухапване." }]);
  });

  it("lets the Healer protect against a faction kill", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечителят спря нощна атака.", actorUserId: "healer" },
    ]);
  });

  it("keeps a priest blessing active after it protects the blessed player", () => {
    const result = resolveNight(players, [
      action("vampire", { kind: "faction_kill", targetUserId: "priested" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.delayedDeaths).toEqual([]);
    expect(result.protectedByPriest).toEqual(["priested"]);
  });

  it("lets the seer see only whether a target is a night threat", () => {
    const result = resolveNight(players, [
      action("seer", { kind: "check_role", targetUserId: "jester" }),
    ]);

    expect(result.checks).toEqual([
      expect.objectContaining({ actorUserId: "seer", targetUserId: "jester", isEvil: false }),
    ]);
  });

  it("lets the roleblocker stop another night action", () => {
    const result = resolveNight(players, [
      action("roleblocker", { kind: "roleblock", targetUserId: "vigilante" }),
      action("vigilante", { kind: "faction_kill", targetUserId: "mafioso" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.privateMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetUserId: "vigilante",
          messageBg: "Блокиращият спря нощното ти действие.",
        }),
      ]),
    );
  });

  it("applies roleblock before Witch consumables regardless of submission order", () => {
    const result = resolveNight(players, [
      action("witch", { kind: "witch_poison", targetUserId: "civilian" }),
      action("roleblocker", { kind: "roleblock", targetUserId: "witch" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.privateMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetUserId: "witch" }),
    ]));
  });

  it("lets the lawyer cover make an evil target look clean", () => {
    const result = resolveNight(players, [
      action("lawyer", { kind: "lawyer_cover", targetUserId: "mafioso" }),
      action("commissioner", { kind: "check_alignment", targetUserId: "mafioso" }),
      action("seer", { kind: "check_role", targetUserId: "mafioso" }),
    ]);

    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorUserId: "commissioner",
          targetUserId: "mafioso",
          isEvil: false,
          coveredByLawyer: true,
        }),
        expect.objectContaining({
          actorUserId: "seer",
          targetUserId: "mafioso",
          isEvil: false,
          coveredByLawyer: true,
        }),
      ]),
    );
  });

  it("keeps the Cook protection out of public night narration", () => {
    const result = resolveNight(
      [
        { userId: "cook", role: "cook", alive: true },
        { userId: "werewolf", role: "werewolf", alive: true },
      ],
      [action("werewolf", { kind: "faction_kill", targetUserId: "cook" })],
    );

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      expect.objectContaining({ userId: "cook", public: false }),
    ]);
  });

  it("lets the Healer protect against Witch poison", () => {
    const result = resolveNight(players, [
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
      action("witch", { kind: "witch_poison", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечителят спря нощна атака.", actorUserId: "healer" },
    ]);
  });

  it("lets the Doctor protect against Witch poison", () => {
    const result = resolveNight(players, [
      action("doctor", { kind: "healer_protect", targetUserId: "civilian" }),
      action("witch", { kind: "witch_poison", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Докторът спря нощна смърт.", actorUserId: "doctor" },
    ]);
  });

  it("uses the supplied seat order for the Investigator's adjacent trio", () => {
    const orderedPlayers: PrivatePlayerForNight[] = [
      { userId: "investigator", role: "investigator", alive: true },
      { userId: "left-seat", role: "werewolf", alive: true },
      { userId: "center-seat", role: "ordinary_villager", alive: true },
      { userId: "right-seat", role: "healer", alive: true },
      { userId: "far-seat", role: "ordinary_villager", alive: true },
    ];

    const result = resolveNight(orderedPlayers, [
      action("investigator", { kind: "investigator_check", targetUserId: "center-seat" }),
    ]);

    expect(result.checks).toEqual([
      expect.objectContaining({
        actorUserId: "investigator",
        targetUserId: "center-seat",
        targetUserIds: ["left-seat", "center-seat", "right-seat"],
        isEvil: true,
      }),
    ]);
  });

  it("lets the Healer protect against a Vigilante kill", () => {
    const result = resolveNight(players, [
      action("vigilante", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечителят спря нощна атака.", actorUserId: "healer" },
    ]);
  });

  it("lets the Healer protect against a Blacksmith sword kill", () => {
    const result = resolveNight(players, [
      action("blacksmith", {
        kind: "blacksmith_sword",
        receiverUserId: "vigilante",
        targetUserId: "civilian",
      }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);

    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечителят спря нощна атака.", actorUserId: "healer" },
    ]);
  });

  it("makes the bodyguard absorb the death meant for the protected target", () => {
    const result = resolveNight(players, [
      action("bodyguard", { kind: "healer_protect", targetUserId: "commissioner" }),
      action("mafioso", { kind: "faction_kill", targetUserId: "commissioner" }),
      action("don", { kind: "faction_kill", targetUserId: "commissioner" }),
      action("lawyer", { kind: "faction_kill", targetUserId: "commissioner" }),
    ]);

    expect(result.deaths).toEqual([{
      userId: "bodyguard",
      causeBg: "Загина, докато пазеше друг играч.",
      roleHiddenCauseBg: HIDDEN_NIGHT_DEATH_CAUSE_BG,
    }]);
    expect(result.preventedDeaths).toEqual([
      { userId: "commissioner", reasonBg: "Бодигардът пое нощната атака.", actorUserId: "bodyguard", revealsActorRole: true },
    ]);
  });

  it("credits the effective protection instead of an unused lower-priority protection", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
      action("doctor", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);
    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths.map((event) => event.actorUserId)).toEqual(["healer"]);
  });

  it("does not give credit to a roleblocked protector", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
      action("roleblocker", { kind: "roleblock", targetUserId: "healer" }),
      action("doctor", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);
    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths.map((event) => event.actorUserId)).toEqual(["doctor"]);
  });

  it("credits the Witch only when a lethal source is actually prevented", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("witch", { kind: "witch_heal", targetUserId: "civilian" }),
    ]);
    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([
      { userId: "civilian", reasonBg: "Лечебната отвара спря нощна атака.", actorUserId: "witch" },
    ]);
    expect(resolveNight(players, [action("witch", { kind: "witch_heal", targetUserId: "civilian" })])
      .preventedDeaths).toEqual([]);
  });

  it("does not guess credit when identical protections overlap", () => {
    const result = resolveNight([
      ...players,
      { userId: "other-healer", role: "healer", alive: true },
    ], [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
      action("other-healer", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);
    expect(result.deaths).toEqual([]);
    expect(result.preventedDeaths).toEqual([{ userId: "civilian", reasonBg: "Лечителят спря нощна атака." }]);
  });

  it("retains both immediate and delayed prevention metadata for the same actor", () => {
    const result = resolveNight(players, [
      action("werewolf", { kind: "faction_kill", targetUserId: "civilian" }),
      action("vampire", { kind: "faction_kill", targetUserId: "civilian" }),
      action("healer", { kind: "healer_protect", targetUserId: "civilian" }),
    ]);
    expect(result.deaths).toEqual([]);
    expect(result.delayedDeaths).toEqual([]);
    expect(result.preventedDeaths.map((event) => event.actorUserId)).toEqual(["healer", "healer"]);
  });
});

function action(actorUserId: string, command: SubmittedNightAction["action"]): SubmittedNightAction {
  return {
    actorUserId,
    action: command,
  };
}
