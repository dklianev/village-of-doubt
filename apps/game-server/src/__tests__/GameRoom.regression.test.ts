import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { boot, type ColyseusTestServer } from "@colyseus/testing";
import type { Room as ClientRoom } from "@colyseus/sdk";
import type { NightActionCapabilities, RoleCode } from "@werewolf/shared";
import appConfig from "../app.config.js";
import { GameRoom } from "../rooms/GameRoom.js";
import type { GameState } from "../rooms/schemas/GameState.js";

interface JoinedClient {
  client: ClientRoom<GameRoom, GameState>;
  userId: string;
  displayName: string;
}

interface RoleClient extends JoinedClient {
  role: RoleCode;
}

describe("GameRoom gameplay regressions", () => {
  let colyseus: ColyseusTestServer;
  let previousAllowDevAuth: string | undefined;
  let previousNodeEnv: string | undefined;
  const nightFloorRatio = GameRoom.nightEarlyEndFloorRatio;

  beforeAll(async () => {
    // These cases check what a night resolves to, not how long it lasts.
    GameRoom.nightEarlyEndFloorRatio = 0;
    previousAllowDevAuth = process.env.ALLOW_DEV_AUTH;
    previousNodeEnv = process.env.NODE_ENV;
    process.env.ALLOW_DEV_AUTH = "true";
    process.env.NODE_ENV = "test";
    colyseus = await boot(appConfig, 2679);
  });

  afterEach(async () => {
    await colyseus?.cleanup();
  });

  afterAll(async () => {
    GameRoom.nightEarlyEndFloorRatio = nightFloorRatio;
    await colyseus?.shutdown();
    restoreEnvValue("ALLOW_DEV_AUTH", previousAllowDevAuth);
    restoreEnvValue("NODE_ENV", previousNodeEnv);
  });

  it("rejects impossible manual role counts before any role is revealed", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "BADRPL",
      mode: "mafia_free",
      playerCount: 4,
      roles: {
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "bad-role");

    const error = clients[0]?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    clients[0]?.client.send("startGame", {});

    await expect(error).resolves.toMatchObject({
      messageBg: "Броят роли (3) не съвпада с броя играчи (4).",
    });
    expect(serverRoom.state.phase).toBe("lobby");
  });

  it("rejects a duplicate live room code before a second room can start", async () => {
    await colyseus.createRoom<GameRoom>("game", {
      code: "DUPLVE",
      mode: "werewolves_classic",
      playerCount: 6,
    });

    await expect(
      colyseus.createRoom<GameRoom>("game", {
        code: "DUPLVE",
        mode: "mafia_free",
        playerCount: 6,
      }),
    ).rejects.toThrow("Стая с този код вече е отворена.");
  });

  it("acknowledges accepted chat requests and rejects invalid ones without losing delivery state", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "CHT234",
      mode: "werewolves_classic",
      playerCount: 6,
      communicationMode: "built_in_chat",
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "chat-ack");
    const speaker = clients[0]?.client;
    expect(speaker).toBeDefined();

    serverRoom.state.phase = "day_discussion";
    await expect(speaker?.request("sendChat", { channel: "public", message: "Чувате ли ме?" })).resolves.toEqual({
      accepted: true,
    });

    const safeError = speaker?.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    await expect(speaker?.request("sendChat", { channel: "mafia", message: "Чужд канал" })).resolves.toEqual({
      accepted: false,
    });
    await expect(safeError).resolves.toMatchObject({ messageBg: expect.any(String) });
  });

  it.each([
    {
      code: "BADMDE",
      hostileOptions: { mode: "mystery" },
      messageBg: "Невалиден режим на игра.",
    },
    {
      code: "BADNAR",
      hostileOptions: { narratorMode: "full_human" },
      messageBg: "Режимът с човешки Разказвач още не е достъпен в бета версията. Избери Автоматичен Разказвач.",
    },
    {
      code: "BADVSE",
      hostileOptions: { roomVisibility: "friends" },
      messageBg: "Невалидна видимост на стаята.",
    },
    {
      code: "BADRLE",
      hostileOptions: { roles: { ordinary_villager: 4, werewolf: "2" } },
      messageBg: "Съставът на ролите не е валиден.",
    },
    {
      code: "BADMAX",
      hostileOptions: { maxPlayers: 999 },
      messageBg: "Максималният брой играчи трябва да е цяло число между 1 и 30.",
    },
    {
      code: "BADBKL",
      hostileOptions: { firstNightKill: "false" },
      messageBg: "Една от настройките на стаята не е валидна.",
    },
    {
      code: "BADTMR",
      hostileOptions: { tempoProfile: "manual", customTimers: { voteSeconds: "веднага" } },
      messageBg: "Настройките на таймерите не са валидни.",
    },
  ])("rejects hostile authoritative room options for $code", async ({ code, hostileOptions, messageBg }) => {
    await expect(
      colyseus.createRoom<GameRoom>("game", {
        code,
        mode: "werewolves_classic",
        playerCount: 6,
        ...hostileOptions,
      } as never),
    ).rejects.toThrow(messageBg);
  });

  it("rejects a non-string room code with a safe Bulgarian error", async () => {
    await expect(colyseus.createRoom<GameRoom>("game", {
      code: 123456,
      mode: "werewolves_classic",
      playerCount: 6,
    } as never)).rejects.toThrow("Невалиден код на стая.");
  });

  it("preserves public room visibility when the game starts", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "PUBVJS",
      mode: "werewolves_classic",
      playerCount: 6,
      roomVisibility: "public",
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "public-visibility");

    await startGameAndCollectRoles(clients);

    expect((serverRoom as unknown as { config: { roomVisibility: string } }).config.roomVisibility)
      .toBe("public");
  });

  it("synchronizes the doctor self-protection option into public room state", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "DCS2LX",
      mode: "mafia_free",
      playerCount: 4,
      doctorCanSelfProtect: true,
    });

    expect(serverRoom.state.doctorCanSelfProtect).toBe(true);
  });

  it("delivers faction chat only to the matching faction", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MAFCHT",
      mode: "mafia_free",
      playerCount: 4,
      roles: {
        civilian: 1,
        commissioner: 1,
        mafioso: 1,
        don: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "mafia-chat");
    const roleClients = await startGameAndCollectRoles(clients);
    const mafia = roleClients.filter((item) => item.role === "mafioso" || item.role === "don");
    const village = roleClients.find((item) => item.role === "civilian" || item.role === "commissioner");

    expect(mafia).toHaveLength(2);
    expect(village).toBeTruthy();
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const senderMessage = mafia[0]?.client.waitForMessage("private_chat") as Promise<{ id: string; channel: string; message: string }>;
    const recipientMessage = mafia[1]?.client.waitForMessage("private_chat") as Promise<{ id: string; channel: string; message: string }>;
    const villageMessage = village?.client.waitForMessage("private_chat", 150) as Promise<unknown>;
    mafia[0]?.client.send("sendChat", { channel: "mafia", message: "Тайна нощна уговорка" });

    const [senderPayload, recipientPayload] = await Promise.all([senderMessage, recipientMessage]);
    expect(senderPayload).toMatchObject({
      channel: "mafia",
      message: "Тайна нощна уговорка",
    });
    expect(recipientPayload).toMatchObject({
      channel: "mafia",
      message: "Тайна нощна уговорка",
    });
    expect(senderPayload.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(recipientPayload.id).toBe(senderPayload.id);
    await expect(villageMessage).rejects.toThrow("timed out");
  });

  it("lets Cupid link two lovers through private events only", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "CUPJD3",
      mode: "werewolves_classic",
      playerCount: 6,
      roles: {
        cupid: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "cupid");
    const roleClients = await startGameAndCollectRoles(clients);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch();

    const cupid = roleClients.find((item) => item.role === "cupid");
    const lovers = roleClients.filter((item) => item.userId !== cupid?.userId).slice(0, 2);
    expect(cupid).toBeTruthy();
    expect(lovers).toHaveLength(2);

    const firstLoverMessage = lovers[0]?.client.waitForMessage("private_lovers") as Promise<{ loverUserId: string }>;
    const secondLoverMessage = lovers[1]?.client.waitForMessage("private_lovers") as Promise<{ loverUserId: string }>;
    const cupidAck = cupid?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    cupid?.client.send("submitNightAction", {
      action: {
        kind: "cupid_link",
        firstUserId: lovers[0]?.userId,
        secondUserId: lovers[1]?.userId,
      },
    });
    await cupidAck;
    clients[0]?.client.send("narratorAdvance", {});

    await expect(firstLoverMessage).resolves.toMatchObject({ loverUserId: lovers[1]?.userId });
    await expect(secondLoverMessage).resolves.toMatchObject({ loverUserId: lovers[0]?.userId });
    expect([...serverRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("избра Влюбените"))).toBe(false);
  });

  it("lets the Witch replace a pending poison target before resolution", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "WJTCH3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        witch: 1,
        seer: 1,
        ordinary_villager: 3,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "witch");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const witch = roleClients.find((item) => item.role === "witch");
    const targets = roleClients.filter((item) => item.userId !== witch?.userId);
    expect(witch).toBeTruthy();

    const firstAck = witch?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_poison", targetUserId: targets[0]?.userId },
    });
    await expect(firstAck).resolves.toBeTruthy();

    const replacementAck = witch?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_poison", targetUserId: targets[1]?.userId },
    });
    await expect(replacementAck).resolves.toBeTruthy();

    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => findPublicPlayer(serverRoom, targets[1]?.userId)?.alive === false,
      "Witch replacement poison did not resolve against the latest target.",
    );

    expect(findPublicPlayer(serverRoom, targets[0]?.userId)?.alive).toBe(true);
    expect(findPublicPlayer(serverRoom, targets[1]?.userId)?.alive).toBe(false);
  });

  it("lets a faction actor replace a pending kill target without adding a second vote", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "FCTRP3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        ordinary_villager: 5,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "faction-replace");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const targets = roleClients.filter((item) => item.role === "ordinary_villager");
    expect(werewolf).toBeTruthy();
    expect(targets.length).toBeGreaterThanOrEqual(2);

    const firstAck = werewolf?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: targets[0]?.userId },
    });
    await expect(firstAck).resolves.toBeTruthy();

    const replacementAck = werewolf?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: targets[1]?.userId },
    });
    await expect(replacementAck).resolves.toBeTruthy();

    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => findPublicPlayer(serverRoom, targets[1]?.userId)?.alive === false,
      "Faction replacement kill did not resolve against the latest target.",
    );

    expect(findPublicPlayer(serverRoom, targets[0]?.userId)?.alive).toBe(true);
    expect(findPublicPlayer(serverRoom, targets[1]?.userId)?.alive).toBe(false);
  });

  it("lets the Witch use both potions in the same night", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "WJTCH2",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        witch: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "witch-both");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const witch = roleClients.find((item) => item.role === "witch");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const savedTarget = roleClients.find((item) => item.role === "ordinary_villager");
    const poisonedTarget = roleClients.find((item) => item.role === "ordinary_villager" && item.userId !== savedTarget?.userId);
    expect(witch).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(savedTarget).toBeTruthy();
    expect(poisonedTarget).toBeTruthy();

    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: savedTarget?.userId },
    });
    await serverRoom.waitForNextPatch(20);
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_heal", targetUserId: savedTarget?.userId },
    });
    await serverRoom.waitForNextPatch(20);
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_poison", targetUserId: poisonedTarget?.userId },
    });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, savedTarget?.userId)?.alive).toBe(true);
    expect(findPublicPlayer(serverRoom, poisonedTarget?.userId)?.alive).toBe(false);
  });

  it("refreshes Witch capabilities after a faction victim is announced", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "WCAP23",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        witch: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "witch-cap");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const witch = roleClients.find((item) => item.role === "witch");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const savedTarget = roleClients.find((item) => item.role === "ordinary_villager");
    expect(witch).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(savedTarget).toBeTruthy();

    await drainNightActionCapabilities(witch?.client);

    const refreshedCapabilities = waitForNightActionCapabilitiesMatching(
      witch?.client,
      (capabilities) => capabilities.availableKinds.includes("witch_heal"),
    );
    const factionAck = werewolf?.client.waitForMessage("night_action_ack") as Promise<{ phase: string }>;
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: savedTarget?.userId },
    });

    await expect(factionAck).resolves.toMatchObject({ phase: "first_night" });
    await expect(refreshedCapabilities).resolves.toMatchObject({
      availableKinds: expect.arrayContaining(["witch_heal"]),
      usedFlags: expect.not.objectContaining({ witch_heal: expect.anything() }),
    });

    const healAck = witch?.client.waitForMessage("night_action_ack") as Promise<{ phase: string }>;
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_heal", targetUserId: savedTarget?.userId },
    });
    await expect(healAck).resolves.toMatchObject({ phase: "first_night" });
  });

  it("lets the Priest give one persistent blessing that blocks a night death", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "PRJEST",
      mode: "werewolves_classic",
      playerCount: 6,
      firstNightKill: true,
      roles: {
        priest: 1,
        blacksmith: 1,
        vampire_hunter: 1,
        witch: 1,
        ordinary_villager: 1,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "priest");
    const roleClients = await startGameAndCollectRoles(clients);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch();

    const priest = roleClients.find((item) => item.role === "priest");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const blessed = roleClients.find((item) => item.role === "ordinary_villager");
    expect(priest).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(blessed).toBeTruthy();

    priest?.client.send("submitNightAction", {
      action: { kind: "priest_bless", targetUserId: blessed?.userId },
    });
    await serverRoom.waitForNextPatch(20);

    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: blessed?.userId },
    });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    const blessedState = [...serverRoom.state.players.values()].find((player) => player.userId === blessed?.userId);
    expect(blessedState?.alive).toBe(true);
    expect([...serverRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("Благословия спря"))).toBe(true);
  });

  it("lets the automatic narrator run the Thief role swap", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "THJEF3",
      mode: "werewolves_classic",
      playerCount: 6,
      firstNightKill: true,
      roles: {
        thief: 1,
        werewolf: 1,
        ordinary_villager: 3,
        seer: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "thief");
    const roleClients = await startGameAndCollectRoles(clients);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch();

    const thief = roleClients.find((item) => item.role === "thief");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const villager = roleClients.find((item) => item.role === "ordinary_villager");
    expect(thief).toBeTruthy();
    expect(werewolf).toBeTruthy();

    const thiefRoleUpdate = thief?.client.waitForMessage("private_role") as Promise<{ role: RoleCode }>;
    const targetRoleUpdate = werewolf?.client.waitForMessage("private_role") as Promise<{ role: RoleCode }>;
    const targetSystem = werewolf?.client.waitForMessage("system") as Promise<{ messageBg: string }>;
    thief?.client.send("submitNightAction", {
      action: { kind: "thief_steal", targetUserId: werewolf?.userId },
    });
    await expect(thiefRoleUpdate).resolves.toMatchObject({ role: "werewolf" });
    await expect(targetRoleUpdate).resolves.toMatchObject({ role: "ordinary_villager" });
    await expect(targetSystem).resolves.toMatchObject({
      messageBg: "Крадецът взе картата ти. Вече си Обикновен селянин.",
    });

    const firstNightActionAck = thief?.client.waitForMessage("night_action_ack") as Promise<{ phase: string }>;
    thief?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: villager?.userId },
    });
    await expect(firstNightActionAck).resolves.toMatchObject({ phase: "first_night" });
    clients[0]?.client.send("narratorAdvance", {});

    await advanceToPhase(clients[0]?.client, serverRoom, "night");
    const rejectedWerewolfAction = werewolf?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: villager?.userId },
    });
    await expect(rejectedWerewolfAction).resolves.toMatchObject({
      messageBg: "Тази роля няма право на това нощно действие.",
    });

    const thiefChat = thief?.client.waitForMessage("private_chat") as Promise<{ channel: string }>;
    const oldWerewolfChat = werewolf?.client.waitForMessage("private_chat", 150) as Promise<unknown>;
    thief?.client.send("sendChat", { channel: "werewolves", message: "Новият вълк съм аз." });

    await expect(thiefChat).resolves.toMatchObject({ channel: "werewolves" });
    await expect(oldWerewolfChat).rejects.toThrow("timed out");
  });

  it("rejects Healer self-protection", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "HEAL23",
      mode: "werewolves_classic",
      playerCount: 6,
      roles: {
        healer: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "healer");
    const roleClients = await startGameAndCollectRoles(clients);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch();

    const healer = roleClients.find((item) => item.role === "healer");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    expect(healer).toBeTruthy();
    expect(werewolf).toBeTruthy();

    const error = healer?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    healer?.client.send("submitNightAction", {
      action: { kind: "healer_protect", targetUserId: healer?.userId },
    });
    await expect(error).resolves.toMatchObject({
      messageBg: "Лечителят не може да пази себе си.",
    });

    const savedTarget = roleClients.find((item) => item.role === "ordinary_villager");
    expect(savedTarget).toBeTruthy();
    healer?.client.send("submitNightAction", {
      action: { kind: "healer_protect", targetUserId: savedTarget?.userId },
    });
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: savedTarget?.userId },
    });
    const ignoredAdvanceError = clients[0]?.client.waitForMessage("safe_error", 200).catch(() => undefined);
    clients[0]?.client.send("narratorAdvance", {});
    await ignoredAdvanceError;
    await serverRoom.waitForNextPatch(20);

    const savedState = [...serverRoom.state.players.values()].find((player) => player.userId === savedTarget?.userId);
    expect(savedState?.alive).toBe(true);
  });

  it("keeps the Healer repeat-target guard tied to the last resolved night", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "HEAL22",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        healer: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "healer-repeat");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const healer = roleClients.find((item) => item.role === "healer");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const firstTarget = roleClients.find((item) => item.role === "ordinary_villager");
    const alternateTarget = roleClients.find(
      (item) => item.role === "ordinary_villager" && item.userId !== firstTarget?.userId,
    );
    expect(healer).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(firstTarget).toBeTruthy();
    expect(alternateTarget).toBeTruthy();

    healer?.client.send("submitNightAction", {
      action: { kind: "healer_protect", targetUserId: firstTarget?.userId },
    });
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: firstTarget?.userId },
    });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20).catch(() => undefined);
    expect(findPublicPlayer(serverRoom, firstTarget?.userId)?.alive).toBe(true);

    await advanceToPhase(clients[0]?.client, serverRoom, "night");

    const alternateAck = healer?.client.waitForMessage("night_action_ack") as Promise<{ phase: string }>;
    healer?.client.send("submitNightAction", {
      action: { kind: "healer_protect", targetUserId: alternateTarget?.userId },
    });
    await expect(alternateAck).resolves.toMatchObject({ phase: "night" });

    const repeatError = healer?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    healer?.client.send("submitNightAction", {
      action: { kind: "healer_protect", targetUserId: firstTarget?.userId },
    });

    await expect(repeatError).resolves.toMatchObject({
      messageBg: "Лечителят не може да пази същия играч две нощи поред.",
    });
  });

  it("enters hunter revenge when the Hunter dies at night", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "HUNT23",
      mode: "werewolves_classic",
      playerCount: 6,
      firstNightKill: true,
      roles: {
        hunter: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "hunter");
    const roleClients = await startGameAndCollectRoles(clients);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch();

    const hunter = roleClients.find((item) => item.role === "hunter");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const revengeTarget = roleClients.find((item) => item.role === "ordinary_villager");
    expect(hunter).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(revengeTarget).toBeTruthy();

    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: hunter?.userId },
    });
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("hunter_revenge");

    const revengeAck = hunter?.client.waitForMessage("hunter_revenge_ack") as Promise<{ targetUserId: string }>;
    hunter?.client.send("submitHunterRevenge", { targetUserId: revengeTarget?.userId });
    await expect(revengeAck).resolves.toMatchObject({ targetUserId: revengeTarget?.userId });
    await serverRoom.waitForNextPatch(20);
    const targetState = [...serverRoom.state.players.values()].find((player) => player.userId === revengeTarget?.userId);
    expect(targetState?.alive).toBe(false);
  });

  it.each(["werewolves_classic", "mafia_free"] as const)("keeps a voted-out Jester private until the %s finale, including resync and rejoin", async (mode) => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "JESTER",
      mode,
      playerCount: 6,
      revealRolesOnDeath: true,
      firstNightKill: false,
      roles: mode === "mafia_free" ? { jester: 1, civilian: 4, mafioso: 1 } : { jester: 1, ordinary_villager: 4, werewolf: 1 },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "jester");
    const roleClients = await startGameAndCollectRoles(clients);
    const jester = roleClients.find((item) => item.role === "jester")!;
    const enemy = roleClients.find((item) => item.role === "mafioso" || item.role === "werewolf")!;
    const outsider = roleClients.find((item) => item !== jester)!;
    const privateMessage = vi.fn();
    const outsiderMessage = vi.fn();
    const earlyAchievement = vi.fn();
    jester.client.onMessage("system", privateMessage);
    outsider.client.onMessage("system", outsiderMessage);
    jester.client.onMessage("achievements_unlocked", earlyAchievement);
    const internals = serverRoom as unknown as {
      evaluateWin: () => { personalWinnerPlayerIds: string[] };
      persistGameEvent: (type: string, event?: Record<string, unknown>) => void;
      transitionTo: (phase: string) => void;
    };
    const persist = vi.spyOn(internals, "persistGameEvent");
    await advanceToVoting(clients[0]?.client, serverRoom);
    for (const client of clients) {
      client.client.send("submitVote", { targetUserId: jester.userId });
    }
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("resolution");
    expect(serverRoom.state.winnerTeam).toBe("");
    expect(serverRoom.state.revealRolesOnDeath).toBe(false);
    expect(findPublicPlayer(serverRoom, jester.userId)?.alive).toBe(false);
    expect(findPublicPlayer(serverRoom, jester.userId)?.revealedRole).toBe("");
    expect([...serverRoom.state.publicEvents.values()].some((event) => /Шут|лична победа/.test(event.messageBg))).toBe(false);
    expect([...outsider.client.state.players.values()].every((player) => player.revealedRole === "")).toBe(true);
    expect(privateMessage).toHaveBeenCalledWith(expect.objectContaining({ messageBg: expect.stringContaining("Постигна лична победа") }));
    expect(outsiderMessage).not.toHaveBeenCalled();
    expect(earlyAchievement).not.toHaveBeenCalled();
    expect(internals.evaluateWin().personalWinnerPlayerIds).toContain(jester.userId);
    expect(persist).toHaveBeenCalledWith("jester_personal_win", { actorId: jester.userId, targetId: jester.userId, visibility: "private" });
    expect(persist).toHaveBeenCalledWith("death", expect.objectContaining({ payload: expect.objectContaining({ revealRole: null }) }));

    // A fresh connection restores the personal result without leaking it to other clients.
    const rejoined = await colyseus.connectTo<GameRoom>(serverRoom, { code: serverRoom.state.code, userId: jester.userId, displayName: jester.displayName });
    const restored = rejoined.waitForMessage("system");
    await rejoined.request("syncPrivateState");
    await expect(restored).resolves.toMatchObject({ messageBg: expect.stringContaining("Постигна лична победа") });
    await outsider.client.request("syncPrivateState");
    expect(outsiderMessage).not.toHaveBeenCalled();
    expect([...serverRoom.state.publicEvents.values()].some((event) => /Шут|лична победа/.test(event.messageBg))).toBe(false);

    // Event-buffer truncation must not lose a deferred award.
    for (let index = 0; index < 510; index += 1) internals.persistGameEvent("test_padding");
    const unlockMessage = rejoined.waitForMessage("achievements_unlocked");
    const host = clients[0]?.userId === jester.userId ? rejoined : clients[0]?.client;
    await advanceToVoting(host, serverRoom);
    for (const client of roleClients.filter((item) => item !== jester)) {
      client.client.send("submitVote", { targetUserId: enemy.userId });
    }
    await serverRoom.waitForNextPatch(20);
    expect(findPublicPlayer(serverRoom, enemy.userId)?.revealedRole).toBe("");
    host?.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("game_over");
    expect(serverRoom.state.winnerTeam).toBe("village");
    expect(findPublicPlayer(serverRoom, jester.userId)?.revealedRole).toBe("jester");
    expect([...serverRoom.state.players.values()].filter((player) => player.playing).every((player) => Boolean(player.revealedRole))).toBe(true);
    expect([...serverRoom.state.publicEvents.values()].filter((event) => event.messageBg.includes("беше Шут"))).toHaveLength(1);
    await expect(unlockMessage).resolves.toMatchObject({ achievementIds: expect.arrayContaining(["jester_win"]) });
    internals.transitionTo("game_over");
    expect([...serverRoom.state.publicEvents.values()].filter((event) => event.messageBg.includes("беше Шут"))).toHaveLength(1);
  });

  it.each(["werewolves_classic", "mafia_free"] as const)("does not grant or reveal a Jester personal win after a %s night kill", async (mode) => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "JESNGT", mode, playerCount: 6, firstNightKill: true, revealRolesOnDeath: true,
      roles: mode === "mafia_free" ? { jester: 1, civilian: 4, mafioso: 1 } : { jester: 1, ordinary_villager: 4, werewolf: 1 },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "night-jester");
    const roles = await startGameAndCollectRoles(clients);
    const jester = roles.find((item) => item.role === "jester")!;
    const enemy = roles.find((item) => item.role === "mafioso" || item.role === "werewolf")!;
    const personalMessage = vi.fn();
    jester.client.onMessage("system", personalMessage);
    await advanceToFirstNight(clients[0]?.client, serverRoom);
    enemy.client.send("submitNightAction", { action: { kind: "faction_kill", targetUserId: jester.userId } });
    await serverRoom.waitForNextPatch(20);
    expect(findPublicPlayer(serverRoom, jester.userId)?.alive).toBe(false);
    expect(findPublicPlayer(serverRoom, jester.userId)?.revealedRole).toBe("");
    expect(personalMessage).not.toHaveBeenCalled();
    expect((serverRoom as unknown as { evaluateWin: () => { personalWinnerPlayerIds: string[] } }).evaluateWin().personalWinnerPlayerIds).toEqual([]);
    expect([...serverRoom.state.publicEvents.values()].some((event) => /Шут|лична победа/.test(event.messageBg))).toBe(false);
  });

  it("rejects manual room configs with roles from another game family", async () => {
    await expect(
      colyseus.createRoom<GameRoom>("game", {
        code: "WRPNGF",
        mode: "mafia_free",
        playerCount: 4,
        roles: {
          civilian: 3,
          werewolf: 1,
        },
      }),
    ).rejects.toThrow("Тези роли не могат да се използват в Мафия: Върколак.");
  });

  it("still asks for a Mayor successor when a Hunter Mayor revenge times out", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MAYHUN",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        hunter: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "mayor-hunter");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const hunter = roleClients.find((item) => item.role === "hunter");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    expect(hunter).toBeTruthy();
    expect(werewolf).toBeTruthy();

    for (const player of serverRoom.state.players.values()) {
      player.mayor = player.userId === hunter?.userId;
    }

    const killAck = werewolf?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: hunter?.userId },
    });
    await expect(killAck).resolves.toBeDefined();
    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => serverRoom.state.phase === "hunter_revenge",
      "Hunter revenge did not interrupt the Mayor's night death.",
    );

    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => serverRoom.state.phase === "mayor_successor",
      "Mayor successor did not follow the expired Hunter revenge.",
    );

    const successor = [...serverRoom.state.players.values()].find((player) => player.playing && player.alive);
    expect(successor).toBeTruthy();
    clients[0]?.client.send("setMayor", { targetUserId: successor?.userId });
    await waitForCondition(
      () => serverRoom.state.phase === "day_announcement",
      "Mayor selection did not resume the day announcement.",
    );
  });

  it("continues to the day announcement after a night Hunter revenge resolves without a winner", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "HUNDAY",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        hunter: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "hunter-day");
    const roleClients = await startGameAndCollectRoles(clients);
    const hunter = roleClients.find((item) => item.role === "hunter");
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const revengeTarget = roleClients.find((item) => item.role === "ordinary_villager");
    expect(hunter).toBeTruthy();
    expect(werewolf).toBeTruthy();
    expect(revengeTarget).toBeTruthy();

    await advanceToFirstNight(clients[0]?.client, serverRoom);
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: hunter?.userId },
    });
    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => serverRoom.state.phase === "hunter_revenge",
      "Hunter revenge did not interrupt the night resolution.",
    );

    hunter?.client.send("submitHunterRevenge", { targetUserId: revengeTarget?.userId });
    await waitForCondition(
      () => serverRoom.state.phase === "day_announcement",
      "Night Hunter revenge should continue to the day announcement.",
    );
    expect(serverRoom.state.phase).toBe("day_announcement");
  });

  it("continues to the day announcement after selecting a Mayor successor for a night death", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MAYDAY",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        ordinary_villager: 5,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "mayor-day");
    const roleClients = await startGameAndCollectRoles(clients);
    const mayor = roleClients.find((item) => item.role === "ordinary_villager");
    const successor = roleClients.find((item) => item.role === "ordinary_villager" && item.userId !== mayor?.userId);
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    expect(mayor).toBeTruthy();
    expect(successor).toBeTruthy();
    expect(werewolf).toBeTruthy();

    for (const player of serverRoom.state.players.values()) {
      player.mayor = player.userId === mayor?.userId;
    }

    await advanceToFirstNight(clients[0]?.client, serverRoom);
    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: mayor?.userId },
    });
    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => serverRoom.state.phase === "mayor_successor",
      "Mayor successor phase did not interrupt the night resolution.",
    );

    clients[0]?.client.send("setMayor", { targetUserId: successor?.userId });
    await waitForCondition(
      () => serverRoom.state.phase === "day_announcement",
      "Night Mayor successor selection should continue to the day announcement.",
    );
    expect(serverRoom.state.phase).toBe("day_announcement");
  });

  it("advances immediately when resuming a phase that was paused at its timer boundary", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "PAUSEX",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        ordinary_villager: 5,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "pause-boundary");
    await startGameAndCollectRoles(clients);
    await advanceToPhase(clients[0]?.client, serverRoom, "day_discussion");

    serverRoom.state.phaseEndsAt = Date.now() - 1;
    clients[0]?.client.send("narratorPause", {});
    await waitForCondition(
      () => serverRoom.state.phase === "paused",
      "The narrator pause command did not pause the room.",
    );

    clients[0]?.client.send("narratorAdvance", {});
    await waitForCondition(
      () => serverRoom.state.phase === "voting",
      "Resuming an expired phase should advance it instead of leaving it without a timer.",
    );
    expect(serverRoom.state.phase).toBe("voting");
  });

  it("marks the secret Mayor role and uses the double vote only as a tie-breaker", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MAYVPT",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        mayor: 1,
        ordinary_villager: 3,
        seer: 1,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "mayor-vote");
    const roleClients = await startGameAndCollectRoles(clients);
    const mayor = roleClients.find((item) => item.role === "mayor");
    expect(mayor).toBeTruthy();

    const mayorState = [...serverRoom.state.players.values()].find((player) => player.userId === mayor?.userId);
    expect(mayorState?.mayor).toBe(false);

    await advanceToVoting(clients[0]?.client, serverRoom);
    const targets = roleClients.filter((item) => item.userId !== mayor?.userId);
    const mayorTarget = targets[0];
    const majorityTarget = targets[1];
    const voters = targets.filter((item) => item.userId !== mayorTarget?.userId && item.userId !== majorityTarget?.userId);
    expect(mayorTarget).toBeTruthy();
    expect(majorityTarget).toBeTruthy();
    expect(voters.length).toBeGreaterThanOrEqual(2);

    mayor?.client.send("submitVote", { targetUserId: mayorTarget?.userId });
    await serverRoom.waitForNextPatch(20);
    voters[0]?.client.send("submitVote", { targetUserId: majorityTarget?.userId });
    await serverRoom.waitForNextPatch(20);
    voters[1]?.client.send("submitVote", { targetUserId: majorityTarget?.userId });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    const mayorTargetState = [...serverRoom.state.players.values()].find((player) => player.userId === mayorTarget?.userId);
    const majorityTargetState = [...serverRoom.state.players.values()].find((player) => player.userId === majorityTarget?.userId);
    expect(mayorTargetState?.alive).toBe(true);
    expect(majorityTargetState?.alive).toBe(false);
  });

  it("lets the Mayor resolve a tied vote", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MAYTJE",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        mayor: 1,
        ordinary_villager: 3,
        seer: 1,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "mayor-tie");
    const roleClients = await startGameAndCollectRoles(clients);
    const mayor = roleClients.find((item) => item.role === "mayor");
    const targets = roleClients.filter((item) => item.userId !== mayor?.userId);
    expect(mayor).toBeTruthy();
    expect(targets.length).toBeGreaterThanOrEqual(2);

    await advanceToVoting(clients[0]?.client, serverRoom);
    mayor?.client.send("submitVote", { targetUserId: targets[0]?.userId });
    await serverRoom.waitForNextPatch(20);
    targets[1]?.client.send("submitVote", { targetUserId: targets[1]?.userId });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    const mayorTargetState = [...serverRoom.state.players.values()].find((player) => player.userId === targets[0]?.userId);
    const otherTargetState = [...serverRoom.state.players.values()].find((player) => player.userId === targets[1]?.userId);
    expect(mayorTargetState?.alive).toBe(false);
    expect(otherTargetState?.alive).toBe(true);
  });

  it("keeps Червена шапчица and Готвач safe from faction attacks", async () => {
    const redRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "REDHD3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        red_riding_hood: 1,
        hunter: 1,
        ordinary_villager: 3,
        werewolf: 1,
      },
    });
    const redClients = await connectPlayers(colyseus, redRoom, 6, "red-hood");
    const redRoles = await startGameAndCollectRoles(redClients);
    await advanceToFirstNight(redClients[0]?.client, redRoom);

    const red = redRoles.find((item) => item.role === "red_riding_hood");
    const werewolf = redRoles.find((item) => item.role === "werewolf");
    expect(red).toBeTruthy();
    expect(werewolf).toBeTruthy();

    werewolf?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: red?.userId },
    });
    redClients[0]?.client.send("narratorAdvance", {});
    await redRoom.waitForNextPatch(20);

    expect(findPublicPlayer(redRoom, red?.userId)?.alive).toBe(true);
    expect([...redRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("Червената шапчица"))).toBe(true);

    const cookRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "CKKD33",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        cook: 1,
        ordinary_villager: 4,
        vampire: 1,
      },
    });
    const cookClients = await connectPlayers(colyseus, cookRoom, 6, "cook");
    const cookRoles = await startGameAndCollectRoles(cookClients);
    await advanceToFirstNight(cookClients[0]?.client, cookRoom);

    const cook = cookRoles.find((item) => item.role === "cook");
    const vampire = cookRoles.find((item) => item.role === "vampire");
    expect(cook).toBeTruthy();
    expect(vampire).toBeTruthy();

    vampire?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: cook?.userId },
    });
    cookClients[0]?.client.send("narratorAdvance", {});
    await cookRoom.waitForNextPatch(20);

    expect(findPublicPlayer(cookRoom, cook?.userId)?.alive).toBe(true);
    expect([...cookRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("Готвачът"))).toBe(false);
  });

  it("delays vampire bites until the end of the day", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "VAMPD3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        ordinary_villager: 5,
        vampire: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "vampire-delay");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const vampire = roleClients.find((item) => item.role === "vampire");
    const target = roleClients.find((item) => item.role === "ordinary_villager");
    expect(vampire).toBeTruthy();
    expect(target).toBeTruthy();

    vampire?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: target?.userId },
    });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("day_announcement");
    expect(findPublicPlayer(serverRoom, target?.userId)?.alive).toBe(true);

    await advanceToPhase(clients[0]?.client, serverRoom, "resolution");
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);
    expect(findPublicPlayer(serverRoom, target?.userId)?.alive).toBe(false);
  });

  it("resolves Blacksmith, Investigator and Vampire Hunter advanced actions", async () => {
    const blacksmithRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "BLACK3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        blacksmith: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const blacksmithClients = await connectPlayers(colyseus, blacksmithRoom, 6, "blacksmith");
    const blacksmithRoles = await startGameAndCollectRoles(blacksmithClients);
    await advanceToFirstNight(blacksmithClients[0]?.client, blacksmithRoom);
    const blacksmith = blacksmithRoles.find((item) => item.role === "blacksmith");
    const receiver = blacksmithRoles.find((item) => item.role === "ordinary_villager");
    const werewolf = blacksmithRoles.find((item) => item.role === "werewolf");
    blacksmith?.client.send("submitNightAction", {
      action: { kind: "blacksmith_sword", receiverUserId: receiver?.userId, targetUserId: werewolf?.userId },
    });
    blacksmithClients[0]?.client.send("narratorAdvance", {});
    await blacksmithRoom.waitForNextPatch(20);
    expect(findPublicPlayer(blacksmithRoom, werewolf?.userId)?.alive).toBe(false);

    await colyseus.cleanup();
    const investigatorRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "JNVST3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        investigator: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const investigatorClients = await connectPlayers(colyseus, investigatorRoom, 6, "investigator");
    const investigatorRoles = await startGameAndCollectRoles(investigatorClients);
    await advanceToFirstNight(investigatorClients[0]?.client, investigatorRoom);
    const investigator = investigatorRoles.find((item) => item.role === "investigator");
    const investigatedWerewolf = investigatorRoles.find((item) => item.role === "werewolf");
    expect(investigator && investigatedWerewolf).toBeTruthy();
    const investigatedIndex = investigatorRoles.findIndex((item) => item.userId === investigatedWerewolf?.userId);
    const expectedTrio = [
      investigatorRoles[(investigatedIndex - 1 + investigatorRoles.length) % investigatorRoles.length]?.userId,
      investigatedWerewolf?.userId,
      investigatorRoles[(investigatedIndex + 1) % investigatorRoles.length]?.userId,
    ];
    const checkMessage = investigator?.client.waitForMessage("private_check_result") as Promise<{
      messageBg: string;
      targetUserIds: string[];
    }>;
    investigator?.client.send("submitNightAction", {
      action: { kind: "investigator_check", targetUserId: investigatedWerewolf?.userId },
    });
    investigatorClients[0]?.client.send("narratorAdvance", {});
    await expect(checkMessage).resolves.toMatchObject({
      messageBg: expect.stringContaining("гореща"),
      targetUserIds: expectedTrio,
    });

    await colyseus.cleanup();
    const hunterRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "VHUNT3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        vampire_hunter: 1,
        witch: 1,
        ordinary_villager: 3,
        werewolf: 1,
      },
    });
    const hunterClients = await connectPlayers(colyseus, hunterRoom, 6, "vampire-hunter");
    const hunterRoles = await startGameAndCollectRoles(hunterClients);
    await advanceToFirstNight(hunterClients[0]?.client, hunterRoom);
    const vampireHunter = hunterRoles.find((item) => item.role === "vampire_hunter");
    const witch = hunterRoles.find((item) => item.role === "witch");
    const innocent = hunterRoles.find((item) => item.role === "ordinary_villager");
    expect(vampireHunter && witch && innocent).toBeTruthy();
    vampireHunter?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: innocent?.userId },
    });
    witch?.client.send("submitNightAction", {
      action: { kind: "witch_poison", targetUserId: innocent?.userId },
    });
    hunterClients[0]?.client.send("narratorAdvance", {});
    await hunterRoom.waitForNextPatch(20);
    await advanceToPhase(hunterClients[0]?.client, hunterRoom, "night");
    const disarmedError = vampireHunter?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    vampireHunter?.client.send("submitNightAction", {
      action: { kind: "faction_kill", targetUserId: hunterRoles.find((item) => item.role === "werewolf")?.userId },
    });
    await expect(disarmedError).resolves.toMatchObject({
      messageBg: "Убиецът на вампири изгуби умението си до края на играта.",
    });
  });

  it("reports Insomniac neighbor activity without exposing roles", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "JNSPM3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        insomniac: 1,
        investigator: 1,
        blacksmith: 1,
        werewolf: 3,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "insomniac");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const insomniac = roleClients.find((item) => item.role === "insomniac");
    expect(insomniac).toBeTruthy();
    const livingOrder = roleClients;
    const insomniacIndex = livingOrder.findIndex((item) => item.userId === insomniac?.userId);
    const neighbor = livingOrder[(insomniacIndex + 1) % livingOrder.length];
    const fallbackTarget = neighbor?.role === "werewolf"
      ? insomniac
      : livingOrder.find((item) => item.userId !== neighbor?.userId && item.userId !== insomniac?.userId);
    const result = insomniac?.client.waitForMessage("private_check_result") as Promise<{ messageBg: string; role?: RoleCode }>;
    submitSimpleAdvancedAction(neighbor, fallbackTarget, livingOrder);
    clients[0]?.client.send("narratorAdvance", {});
    const payload = await result;
    expect(payload).toMatchObject({
      messageBg: expect.stringContaining("двамата ти съседи"),
    });
    expect(payload).not.toHaveProperty("role");
  });

  it("reveals Drunk's real role on the second night", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "DRUNK3",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      roles: {
        drunk: 1,
        ordinary_villager: 4,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "drunk");
    const roleClients = await startGameAndCollectRoles(clients);
    const drunk = roleClients.find((item) => item.role === "drunk");
    expect(drunk).toBeTruthy();

    await advanceToFirstNight(clients[0]?.client, serverRoom);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);
    const roleUpdate = drunk?.client.waitForMessage("private_role") as Promise<{ role: RoleCode }>;
    await advanceToPhase(clients[0]?.client, serverRoom, "night");
    await expect(roleUpdate).resolves.toMatchObject({ role: "ordinary_villager" });
  });

  it("blocks a Mafia night action with the Blocker", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MBLPCK",
      mode: "mafia_free",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        roleblocker: 1,
        vigilante: 1,
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "mafia-block");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const blocker = roleClients.find((item) => item.role === "roleblocker");
    const vigilante = roleClients.find((item) => item.role === "vigilante");
    const mafioso = roleClients.find((item) => item.role === "mafioso");
    expect(blocker && vigilante && mafioso).toBeTruthy();

    blocker?.client.send("submitNightAction", { action: { kind: "roleblock", targetUserId: vigilante?.userId } });
    vigilante?.client.send("submitNightAction", { action: { kind: "faction_kill", targetUserId: mafioso?.userId } });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, mafioso?.userId)?.alive).toBe(true);
  });

  it("preserves an enabled first-night kill override when the game starts", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "FNKJLL",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        ordinary_villager: 5,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "first-kill");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);
    const werewolf = roleClients.find((item) => item.role === "werewolf");
    const target = roleClients.find((item) => item.role === "ordinary_villager");
    const ack = werewolf?.client.waitForMessage("night_action_ack") as Promise<unknown>;
    werewolf?.client.send("submitNightAction", { action: { kind: "faction_kill", targetUserId: target?.userId } });
    await ack;
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, target?.userId)?.alive).toBe(false);
  });

  it("lets the Lawyer make a Mafia target look clean", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "LAWYER",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        lawyer: 1,
        commissioner: 1,
        civilian: 1,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "lawyer");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const lawyer = roleClients.find((item) => item.role === "lawyer");
    const commissioner = roleClients.find((item) => item.role === "commissioner");
    const mafioso = roleClients.find((item) => item.role === "mafioso");
    const result = commissioner?.client.waitForMessage("private_check_result") as Promise<{ isEvil: boolean; messageBg?: string }>;

    lawyer?.client.send("submitNightAction", { action: { kind: "lawyer_cover", targetUserId: mafioso?.userId } });
    await serverRoom.waitForNextPatch(20);
    commissioner?.client.send("submitNightAction", { action: { kind: "check_alignment", targetUserId: mafioso?.userId } });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});

    await expect(result).resolves.toMatchObject({ isEvil: false });
  });

  it("makes the Bodyguard die instead of the protected Mafia target", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "BPDYGD",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      firstNightKill: true,
      roles: {
        bodyguard: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "bodyguard");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToFirstNight(clients[0]?.client, serverRoom);

    const bodyguard = roleClients.find((item) => item.role === "bodyguard");
    const civilian = roleClients.find((item) => item.role === "civilian");
    const mafioso = roleClients.find((item) => item.role === "mafioso");
    bodyguard?.client.send("submitNightAction", { action: { kind: "healer_protect", targetUserId: civilian?.userId } });
    await serverRoom.waitForNextPatch(20);
    mafioso?.client.send("submitNightAction", { action: { kind: "faction_kill", targetUserId: civilian?.userId } });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, civilian?.userId)?.alive).toBe(true);
    expect(findPublicPlayer(serverRoom, bodyguard?.userId)?.alive).toBe(false);
  });

  it("uses Mafia Mayor as the tie-breaker vote", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "MMAYPR",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        mafia_mayor: 1,
        commissioner: 1,
        civilian: 1,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "mafia-mayor");
    const roleClients = await startGameAndCollectRoles(clients);
    const mayor = roleClients.find((item) => item.role === "mafia_mayor");
    const mafioso = roleClients.find((item) => item.role === "mafioso");
    expect(findPublicPlayer(serverRoom, mayor?.userId)?.mayor).toBe(false);
    expect([...serverRoom.state.publicEvents.values()].some(
      (event) => event.messageBg.includes(`${mayor?.displayName} е Кмет`),
    )).toBe(false);

    await advanceToVoting(clients[0]?.client, serverRoom);
    mayor?.client.send("submitVote", { targetUserId: mafioso?.userId });
    mafioso?.client.send("submitVote", { targetUserId: mayor?.userId });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, mafioso?.userId)?.alive).toBe(false);
  });

  it("honors the revote tie-breaker override after game start", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "REVPTE",
      mode: "werewolves_classic",
      playerCount: 6,
      tempoProfile: "manual",
      tieBreaker: "revote",
      roles: {
        ordinary_villager: 5,
        werewolf: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "revote");
    const roleClients = await startGameAndCollectRoles(clients);
    await advanceToVoting(clients[0]?.client, serverRoom);
    const first = roleClients[0];
    const second = roleClients[1];
    const voteAck = first?.client.waitForMessage("vote_ack") as Promise<{ targetUserId: string }>;
    first?.client.send("submitVote", { targetUserId: second?.userId });
    await expect(voteAck).resolves.toMatchObject({ targetUserId: second?.userId });
    await serverRoom.waitForNextPatch(20);
    second?.client.send("submitVote", { targetUserId: first?.userId });
    await serverRoom.waitForNextPatch(20);
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(serverRoom.state.phase).toBe("voting");
    expect([...serverRoom.state.players.values()].every((player) => !player.hasVoted)).toBe(true);
    expect(serverRoom.state.voteTally.length).toBe(0);
    expect([...serverRoom.state.revoteEligibleUserIds]).toEqual(
      expect.arrayContaining([first?.userId, second?.userId]),
    );
    expect([...serverRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("Следва прегласуване"))).toBe(true);

    const outsideTie = roleClients[2];
    const rejectedVote = outsideTie?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    outsideTie?.client.send("submitVote", { targetUserId: outsideTie.userId });
    await expect(rejectedVote).resolves.toMatchObject({
      messageBg: "При прегласуване може да избереш само играч от равенството.",
    });

    const acceptedRevote = first?.client.waitForMessage("vote_ack") as Promise<{ targetUserId: string }>;
    first?.client.send("submitVote", { targetUserId: second?.userId });
    await expect(acceptedRevote).resolves.toMatchObject({ targetUserId: second?.userId });
  });

  it.each(["werewolves_classic", "mafia_free"] as const)("advances the voting cycle after the final voter ACK in repeated tied ballots (%s)", async (mode) => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "CYC234", mode, playerCount: 6, tempoProfile: "manual", tieBreaker: "revote",
      customTimers: { autoAdvanceWhenReady: true },
      roles: mode === "mafia_free" ? { civilian: 5, mafioso: 1 } : { ordinary_villager: 5, werewolf: 1 },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "cycle");
    await startGameAndCollectRoles(clients);
    await advanceToVoting(clients[0]!.client, serverRoom);
    const finalVoter = clients[5]!;
    const observedVotes: boolean[] = [];
    finalVoter.client.onStateChange((state) => {
      const viewer = [...state.players.values()].find((player) => player.userId === finalVoter.userId);
      if (viewer) observedVotes.push(viewer.hasVoted);
    });
    const round = serverRoom.state.round;
    const candidates = [clients[0]!.userId, clients[1]!.userId];

    for (const votingCycle of [1, 2]) {
      // Observe the decoded client ballot, not just the server's patch broadcast.
      const nextVotingCycle = new Promise<void>((resolve) => {
        const onStateChange = (state: GameState) => {
          if (state.votingCycle !== votingCycle + 1) return;
          finalVoter.client.onStateChange.remove(onStateChange);
          resolve();
        };
        finalVoter.client.onStateChange(onStateChange);
      });
      for (const [index, voter] of clients.entries()) {
        const ack = voter.client.waitForMessage("vote_ack");
        voter.client.send("submitVote", { targetUserId: candidates[index < 3 ? 0 : 1] });
        const message = await ack;
        if (index === 5) {
          expect(message).toMatchObject({ phase: "voting", round, votingCycle, targetUserId: candidates[1] });
        }
      }
      await nextVotingCycle;
      expect(serverRoom.state.votingCycle).toBe(votingCycle + 1);
      expect(finalVoter.client.state.votingCycle).toBe(votingCycle + 1);
      expect(finalVoter.client.state.phase).toBe("voting");
      expect(finalVoter.client.state.round).toBe(round);
      expect([...finalVoter.client.state.revoteEligibleUserIds].sort()).toEqual([...candidates].sort());
      expect(findPublicPlayer(serverRoom, finalVoter.userId)?.hasVoted).toBe(false);
    }
    expect(observedVotes.length).toBeGreaterThan(0);
    expect(observedVotes).not.toContain(true);
  });

  it("keeps the voting cycle and skip acknowledgement stable across timer extension and pause/resume", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "CYCTMR", mode: "werewolves_classic", playerCount: 6, tempoProfile: "manual",
      allowSkipVote: true, customTimers: { voteSeconds: 60, autoAdvanceWhenReady: false },
      roles: { ordinary_villager: 5, werewolf: 1 },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "cycle-timer");
    await startGameAndCollectRoles(clients);
    const host = clients[0]!;
    await advanceToVoting(host.client, serverRoom);
    const ack = host.client.waitForMessage("vote_ack");
    host.client.send("submitVote", { targetUserId: "skip" });
    await expect(ack).resolves.toMatchObject({ votingCycle: 1, targetUserId: "skip" });

    const deadline = serverRoom.state.phaseEndsAt;
    host.client.send("narratorExtendTimer", { seconds: 30 });
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phaseEndsAt).toBe(deadline + 30_000);
    expect(serverRoom.state.votingCycle).toBe(1);
    host.client.send("narratorPause", {});
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("paused");
    expect(serverRoom.state.votingCycle).toBe(1);
    host.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);
    expect(serverRoom.state.phase).toBe("voting");
    expect(serverRoom.state.votingCycle).toBe(1);
    expect(findPublicPlayer(serverRoom, host.userId)?.hasVoted).toBe(true);
  });

  it("supports skip votes and absolute-majority no-elimination", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "SKJP23",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      allowSkipVote: true,
      majorityMode: "absolute",
      roles: {
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "skip-vote");
    const roleClients = await startGameAndCollectRoles(clients);
    const mafioso = roleClients.find((item) => item.role === "mafioso");
    await advanceToVoting(clients[0]?.client, serverRoom);

    roleClients[0]?.client.send("submitVote", { targetUserId: mafioso?.userId });
    roleClients[1]?.client.send("submitVote", { targetUserId: "skip" });
    clients[0]?.client.send("narratorAdvance", {});
    await serverRoom.waitForNextPatch(20);

    expect(findPublicPlayer(serverRoom, mafioso?.userId)?.alive).toBe(true);
    expect([...serverRoom.state.publicEvents.values()].some((event) => event.messageBg.includes("абсолютно мнозинство"))).toBe(true);
  });

  it("allows spectators to join a locked room without receiving a private role", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "SPEC23",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "spectator-game");
    await startGameAndCollectRoles(clients);

    const spectator = await colyseus.connectTo(serverRoom, {
      code: serverRoom.state.code,
      userId: "spectator-1",
      displayName: "Наблюдател",
      spectator: true,
    });
    const roleMessage = spectator.waitForMessage("private_role", 150) as Promise<unknown>;
    const publicSpectator = findPublicPlayer(serverRoom, "spectator-1");

    expect(publicSpectator?.playing).toBe(false);
    expect(publicSpectator?.alive).toBe(false);
    await expect(roleMessage).rejects.toThrow("timed out");
  });

  it("removes a departed spectator from an active room without touching players", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "SPECOUT",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "spectator-leave");
    await startGameAndCollectRoles(clients);
    const spectator = await colyseus.connectTo(serverRoom, {
      code: serverRoom.state.code,
      userId: "departed-spectator",
      displayName: "Тръгнал наблюдател",
      spectator: true,
    });

    expect(findPublicPlayer(serverRoom, "departed-spectator")?.playing).toBe(false);
    spectator.leave();
    await delay(50);

    expect(findPublicPlayer(serverRoom, "departed-spectator")).toBeUndefined();
    expect(clients.every(({ userId }) => findPublicPlayer(serverRoom, userId)?.playing)).toBe(true);
  });

  it("keeps the room hostable when a spectator joins before players", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "SPECFJ",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const spectator = await colyseus.connectTo(serverRoom, {
      code: serverRoom.state.code,
      userId: "spectator-first",
      displayName: "Първи наблюдател",
      spectator: true,
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "after-spectator");
    const host = findPublicPlayer(serverRoom, clients[0]?.userId);

    expect(findPublicPlayer(serverRoom, "spectator-first")?.host).toBe(false);
    expect(host?.host).toBe(true);
    expect(host?.playing).toBe(true);

    const spectatorRole = spectator.waitForMessage("private_role", 150) as Promise<unknown>;
    await startGameAndCollectRoles(clients);

    expect(serverRoom.state.phase).not.toBe("lobby");
    await expect(spectatorRole).rejects.toThrow("timed out");
  });

  it("promotes a lobby spectator to player without letting the old spectator session remove the slot", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "SPECPR",
      mode: "mafia_free",
      playerCount: 4,
      tempoProfile: "manual",
      roles: {
        commissioner: 1,
        civilian: 2,
        mafioso: 1,
      },
    });
    const spectator = await colyseus.connectTo(serverRoom, {
      code: serverRoom.state.code,
      userId: "spectator-promote",
      displayName: "Наблюдател играч",
      spectator: true,
    });
    const promotedClient = await colyseus.connectTo(serverRoom, {
      code: serverRoom.state.code,
      userId: "spectator-promote",
      displayName: "Наблюдател играч",
    });
    const promoted = findPublicPlayer(serverRoom, "spectator-promote");

    expect(promoted?.host).toBe(true);
    expect(promoted?.playing).toBe(true);

    spectator.leave();
    await serverRoom.waitForNextPatch(20).catch(() => undefined);
    expect(findPublicPlayer(serverRoom, "spectator-promote")?.playing).toBe(true);

    const otherClients = await connectPlayers(colyseus, serverRoom, 3, "promoted-spectator");
    await startGameAndCollectRoles([
      {
        client: promotedClient,
        userId: "spectator-promote",
        displayName: "Наблюдател играч",
      },
      ...otherClients,
    ]);

    expect(serverRoom.state.phase).not.toBe("lobby");
  });

  it("rejects full-narrator consent commands in automatic beta rooms", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "NRSP23",
      mode: "mafia_free",
      playerCount: 4,
    });
    const clients = await connectPlayers(colyseus, serverRoom, 4, "narrator-player");
    const spectator = await colyseus.connectTo(serverRoom, {
      code: "NRSP23",
      userId: "narrator-spectator",
      displayName: "Наблюдател",
      spectator: true,
    });

    const playerError = clients[0]?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    const spectatorError = spectator.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    clients[0]?.client.send("acceptFullNarrator", {});
    spectator.send("acceptFullNarrator", {});

    await expect(playerError).resolves.toMatchObject({
      messageBg: "Тази стая не използва Пълен Разказвач.",
    });
    await expect(spectatorError).resolves.toMatchObject({
      messageBg: "Тази стая не използва Пълен Разказвач.",
    });
  });

  it("rejects ready changes after the lobby", async () => {
    const serverRoom = await colyseus.createRoom<GameRoom>("game", {
      code: "RDYP23",
      mode: "werewolves_classic",
      playerCount: 6,
    });
    const clients = await connectPlayers(colyseus, serverRoom, 6, "ready-player");
    clients[1]?.client.send("ready", { ready: true });
    await delay(25);
    await startGameAndCollectRoles(clients);

    const error = clients[1]?.client.waitForMessage("safe_error") as Promise<{ messageBg: string }>;
    clients[1]?.client.send("ready", { ready: false });

    await expect(error).resolves.toMatchObject({
      messageBg: "Можеш да промениш готовността си само преди началото.",
    });
    expect(findPublicPlayer(serverRoom, "ready-player-2")?.ready).toBe(true);
  });

});

async function connectPlayers(
  colyseus: ColyseusTestServer,
  room: GameRoom,
  count: number,
  prefix: string,
): Promise<JoinedClient[]> {
  const clients: JoinedClient[] = [];
  for (let index = 0; index < count; index += 1) {
    const userId = `${prefix}-${index + 1}`;
    const displayName = `Играч ${index + 1}`;
    clients.push({
      userId,
      displayName,
      client: await colyseus.connectTo(room, {
        code: room.state.code,
        userId,
        displayName,
      }),
    });
  }
  return clients;
}

async function startGameAndCollectRoles(clients: JoinedClient[]): Promise<RoleClient[]> {
  const rolePromises = clients.map(async (client) => ({
    ...client,
    ...((await waitForPrivateRole(client.client)) as { role: RoleCode; roleNameBg: string }),
  }));
  clients[0]?.client.send("startGame", {});
  return Promise.all(rolePromises);
}

function waitForPrivateRole(client: ClientRoom<GameRoom, GameState>) {
  return client.waitForMessage("private_role") as Promise<{ role: RoleCode; roleNameBg: string }>;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function advanceToVoting(client: ClientRoom<GameRoom, GameState> | undefined, room: GameRoom) {
  while (room.state.phase !== "voting") {
    client?.send("narratorAdvance", {});
    await room.waitForNextPatch(20);
  }
}

async function advanceToFirstNight(client: ClientRoom<GameRoom, GameState> | undefined, room: GameRoom) {
  while (room.state.phase !== "first_night") {
    client?.send("narratorAdvance", {});
    await room.waitForNextPatch(20);
  }
}

async function advanceToPhase(client: ClientRoom<GameRoom, GameState> | undefined, room: GameRoom, phase: string) {
  while (room.state.phase !== phase) {
    client?.send("narratorAdvance", {});
    await room.waitForNextPatch(20);
  }
}

async function drainNightActionCapabilities(client: ClientRoom<GameRoom, GameState> | undefined) {
  if (!client) {
    return;
  }

  while (true) {
    try {
      await client.waitForMessage("night_action_capabilities", 50);
    } catch {
      return;
    }
  }
}

async function waitForCondition(
  condition: () => boolean,
  message: string,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

async function waitForNightActionCapabilitiesMatching(
  client: ClientRoom<GameRoom, GameState> | undefined,
  matches: (capabilities: NightActionCapabilities) => boolean,
) {
  if (!client) {
    throw new Error("Missing client for night action capabilities assertion.");
  }

  let lastCapabilities: NightActionCapabilities | undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const message = await client.waitForMessage("night_action_capabilities", 300) as {
      capabilities: NightActionCapabilities;
    };
    lastCapabilities = message.capabilities;
    if (matches(message.capabilities)) {
      return message.capabilities;
    }
  }

  throw new Error(`No matching night action capabilities received. Last payload: ${JSON.stringify(lastCapabilities)}`);
}

function findPublicPlayer(room: GameRoom, userId: string | undefined) {
  return [...room.state.players.values()].find((player) => player.userId === userId);
}

function restoreEnvValue(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
    return;
  }

  process.env[key] = value;
}

function submitSimpleAdvancedAction(
  actor: RoleClient | undefined,
  target: RoleClient | undefined,
  allPlayers: RoleClient[],
) {
  if (!actor || !target) {
    return;
  }
  if (actor.role === "investigator") {
    actor.client.send("submitNightAction", { action: { kind: "investigator_check", targetUserId: target.userId } });
    return;
  }
  if (actor.role === "blacksmith") {
    const receiver = allPlayers.find((item) => item.userId !== actor.userId && item.userId !== target.userId);
    actor.client.send("submitNightAction", {
      action: { kind: "blacksmith_sword", receiverUserId: receiver?.userId, targetUserId: target.userId },
    });
    return;
  }
  if (actor.role === "priest") {
    actor.client.send("submitNightAction", { action: { kind: "priest_bless", targetUserId: target.userId } });
    return;
  }
  actor.client.send("submitNightAction", { action: { kind: "faction_kill", targetUserId: target.userId } });
}
