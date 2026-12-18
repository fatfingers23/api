import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import {
	CommunityLoader,
	DEFAULT_ROLE_PERMISSIONS,
	offeredDefaultsKey,
	ProvisioningRefused,
} from "@colibri-social/community";
import { communitySpaces } from "@colibri-social/lexicons";
import { XrpcError } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Announcer, silentAnnouncer } from "../announce.js";
import type { AppContext } from "../context.js";
import { ActorViews } from "../views/actor.js";
import { CommunityViews } from "../views/community.js";
import type { ServerFrame } from "../ws/events.js";
import { handleTakeOverCommunity } from "./community-provision.js";

const NOW = "2026-12-18T00:00:00.000Z";
const APPVIEW = "did:web:appview.test";
const TAKEN = "did:plc:takenoverxxxxxxxxxxxxxxxxxxx";
const CALLER = "did:plc:callerxxxxxxxxxxxxxxxxxxxxxxx";
const THEIRS = "https://pds.theirs.test";
const PASSWORD = "correct-horse-battery-staple-9137";

type Request = {
	did: string;
	pdsEndpoint: string;
	identifier: string;
	password: string;
	caller: string;
};

type Hooks = { beforeRegister?: () => Promise<void> };

let database: TestDatabase;
let ctx: AppContext;
let takeOvers: Request[];
let forgotten: string[];
let toUser: Array<{ did: string; frame: ServerFrame }>;
let logged: unknown[][];
let takeOver: (request: Request, hooks?: Hooks) => Promise<unknown>;
let offeredAtRegister: string[] | null | undefined;

const input = { did: TAKEN, identifier: "taken.example", password: PASSWORD };

const fast = () => {
	let tick = 0;

	return { timeoutMs: 20, pollMs: 1, sleep: async () => {}, now: () => tick++ * 10 };
};

const call = (projection: Parameters<typeof handleTakeOverCommunity>[4] = fast()) => {
	return handleTakeOverCommunity(
		ctx,
		new CommunityViews(ctx, new ActorViews(ctx)),
		CALLER,
		input,
		projection,
	);
};

const seedIndex = async (did: string) => {
	const spaces = communitySpaces(did);

	await database.db.insert(database.tables.communities).values({
		did,
		handle: "taken.example",
		name: "Taken Over",
		description: null,
		managingApp: APPVIEW,
		pictureCid: null,
		bannerCid: null,
		requiresApproval: false,
		linkEmbeds: true,
		labelers: [],
		migratedFrom: null,
		profileSpace: spaces.profile,
		configSpace: spaces.configuration,
		membersSpace: spaces.members,
		moderationSpace: spaces.moderation,
		indexedAt: NOW,
	});

	await database.db.insert(database.tables.members).values({
		community: did,
		did: CALLER,
		roles: [],
		joinedAt: NOW,
	});
};

const taken = (did: string) => {
	return {
		did,
		handle: "taken.example",
		spaces: Object.values(communitySpaces(did)),
		repointed: [],
	};
};

const rejection = (code: string) => {
	return new XrpcError(401, code, "rejected", "com.atproto.server.createSession");
};

beforeEach(async () => {
	database = await openTestDatabase();
	takeOvers = [];
	forgotten = [];
	toUser = [];
	logged = [];
	offeredAtRegister = undefined;

	// As the provisioner does: the hook, then the registrations that start the sweeps.
	takeOver = async (request, hooks) => {
		takeOvers.push(request);
		await hooks?.beforeRegister?.();
		offeredAtRegister = await ctx.loader.offeredDefaults(request.did);
		await seedIndex(request.did);

		return taken(request.did);
	};

	const loader = new CommunityLoader({ db: database.db, tables: database.tables });

	const announce: Announcer = {
		...silentAnnouncer,
		toUser: (did, frame) => {
			toUser.push({ did, frame });
		},
	};

	const record = (...args: unknown[]) => {
		logged.push(args);
	};

	ctx = {
		announce,
		config: { PUBLIC_URL: "https://appview.test", APPVIEW_DID: APPVIEW },
		database,
		loader,
		log: { info: record, warn: record, error: record, debug: record },
		hosts: { hostFor: async () => THEIRS },
		credentials: {
			forget: async (community: string) => {
				forgotten.push(community);
			},
		},
		spaceCredentials: { expiry: async () => null },
		provisioner: { takeOver: (request: Request, hooks?: Hooks) => takeOver(request, hooks) },
		identity: {
			resolveDid: async () => {
				throw new Error("no identity in tests");
			},
		},
	} as unknown as AppContext;
});

afterEach(async () => {
	await database.destroy();
});

describe("community.takeOver", () => {
	it("takes over the account on whichever PDS already hosts it and returns the indexed view", async () => {
		const result = await call();

		expect(takeOvers).toEqual([
			{
				did: TAKEN,
				pdsEndpoint: THEIRS,
				identifier: "taken.example",
				password: PASSWORD,
				caller: CALLER,
			},
		]);

		expect(result.community.did).toBe(TAKEN);
		expect(result.community.name).toBe("Taken Over");
		expect(result.community.viewer.isMember).toBe(true);
	});

	it("records the offered defaults before the first space is registered", async () => {
		await call();

		expect(offeredAtRegister).toEqual([...DEFAULT_ROLE_PERMISSIONS]);
		expect(await ctx.loader.offeredDefaults(TAKEN)).toEqual([...DEFAULT_ROLE_PERMISSIONS]);
	});

	it("records no offered defaults when the takeover is refused", async () => {
		takeOver = async () => {
			throw new ProvisioningRefused("forbidden", "no");
		};

		await expect(call()).rejects.toMatchObject({ customErrorName: "Forbidden" });
		expect(await ctx.loader.offeredDefaults(TAKEN)).toBeNull();
	});

	it("does not announce a created community", async () => {
		await call();

		expect(toUser).toEqual([]);
	});

	it("does not reject a DID that is already in the communities table", async () => {
		await seedIndex(TAKEN);

		takeOver = async (request) => {
			takeOvers.push(request);

			return taken(request.did);
		};

		const result = await call();

		expect(result.community.did).toBe(TAKEN);
		expect(takeOvers).toHaveLength(1);
	});

	it.each([
		["identityMismatch", "IdentityMismatch"],
		["notACommunity", "NotACommunity"],
		["forbidden", "Forbidden"],
		["appPassword", "CredentialsRejected"],
	] as const)("maps a %s refusal to %s", async (reason, name) => {
		takeOver = async () => {
			throw new ProvisioningRefused(reason, `refused: ${reason}`);
		};

		await expect(call()).rejects.toMatchObject({ customErrorName: name });
	});

	it("tells the caller an app password is not enough", async () => {
		takeOver = async () => {
			throw new ProvisioningRefused(
				"appPassword",
				"the account's full password is required; an app password is not enough",
			);
		};

		await expect(call()).rejects.toMatchObject({
			message: expect.stringContaining("app password"),
		});
	});

	it("maps a credential rejection at login to CredentialsRejected", async () => {
		takeOver = async () => {
			throw rejection("InvalidPassword");
		};

		await expect(call()).rejects.toMatchObject({ customErrorName: "CredentialsRejected" });
	});

	it("never forgets stored credentials, whatever fails", async () => {
		for (const failure of [
			rejection("InvalidPassword"),
			new ProvisioningRefused("forbidden", "no"),
			new XrpcError(500, "InternalServerError", "boom", "x"),
		]) {
			takeOver = async () => {
				throw failure;
			};

			await call().catch(() => {});
		}

		expect(forgotten).toEqual([]);
	});

	it("reports an unresolvable DID as an upstream failure", async () => {
		ctx.hosts.hostFor = async () => {
			throw new Error("no PDS in the DID document");
		};

		await expect(call()).rejects.toMatchObject({ customErrorName: "UpstreamFailure" });
		expect(takeOvers).toEqual([]);
	});

	it("answers IndexingPending when the takeover completed but indexing has not caught up", async () => {
		takeOver = async (request) => {
			takeOvers.push(request);

			return taken(request.did);
		};

		await expect(call()).rejects.toMatchObject({
			customErrorName: "IndexingPending",
			message: expect.stringContaining("indexing is still running"),
		});
	});

	it("keeps UpstreamFailure for a PDS failure during the takeover", async () => {
		takeOver = async () => {
			throw new XrpcError(500, "InternalServerError", "boom", "x");
		};

		await expect(call()).rejects.toMatchObject({ customErrorName: "UpstreamFailure" });
	});

	it("keeps the offered defaults of a Space this AppView already manages", async () => {
		await database.db.insert(database.tables.serviceState).values({
			key: offeredDefaultsKey(TAKEN),
			value: JSON.stringify(["thread.create"]),
			updatedAt: NOW,
		});

		await call();

		expect(offeredAtRegister).toEqual(["thread.create"]);
		expect(await ctx.loader.offeredDefaults(TAKEN)).toEqual(["thread.create"]);
	});

	it("logs the completed takeover with what it changed, and no password", async () => {
		takeOver = async (request) => {
			takeOvers.push(request);
			await seedIndex(request.did);

			return { ...taken(request.did), repointed: [communitySpaces(request.did).members] };
		};

		await call();

		expect(logged).toContainEqual([
			{ community: TAKEN, caller: CALLER, repointed: 1, spaces: 4 },
			"community.takenOver",
		]);

		expect(JSON.stringify(logged)).not.toContain(PASSWORD);
	});

	it("logs no takeover when it is refused", async () => {
		takeOver = async () => {
			throw new ProvisioningRefused("forbidden", "no");
		};

		await call().catch(() => {});

		expect(logged.map((entry) => entry[1])).not.toContain("community.takenOver");
	});

	it("keeps the password out of every error message and log call", async () => {
		const failures = [
			rejection("InvalidPassword"),
			new ProvisioningRefused("appPassword", "app password"),
			new ProvisioningRefused("forbidden", "no"),
		];

		const messages: string[] = [];

		for (const failure of failures) {
			takeOver = async () => {
				throw failure;
			};

			await call().catch((error: Error) => messages.push(error.message));
		}

		takeOver = async (request) => {
			takeOvers.push(request);

			return taken(request.did);
		};

		await call().catch((error: Error) => messages.push(error.message));

		expect(messages.length).toBeGreaterThan(0);
		expect(messages.join("\n")).not.toContain(PASSWORD);
		expect(JSON.stringify(logged)).not.toContain(PASSWORD);
	});
});
