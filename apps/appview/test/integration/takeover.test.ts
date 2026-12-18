import { randomBytes } from "node:crypto";
import { COLLECTIONS, communitySpaces, SELF, SPACE_TYPES } from "@colibri-social/lexicons";
import {
	DidDocumentSpaceHostResolver,
	PdsAdmin,
	PdsClient,
	type PdsSession,
	SpaceCredentialError,
	SpaceCredentials,
	type XrpcError,
} from "@colibri-social/space";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { type Deps, inventory, takeover, verify } from "../../../rehome/src/commands.js";
import { realDeps } from "../../../rehome/src/deps.js";
import { healCategoryOrders } from "../../src/category-order.js";
import type { AppContext } from "../../src/context.js";
import { backfillHostRecords } from "../../src/federation/host-records.js";
import { healOwnerRolePermissions } from "../../src/heal.js";
import {
	adminPassword,
	createTestUser,
	pdsUrl,
	plcUrl,
	type RunningAppview,
	startAppview,
	type UserFixture,
	unique,
	waitFor,
	waitForPds,
	xrpc,
} from "./harness.js";

const NS = "social.colibri.beta";
const TAKE_OVER = `${NS}.community.takeOver`;
const MANAGED = "com.atproto.managedspace.policy";
const MEMBER_POLICY = "com.atproto.memberspace.policy";
const NAME = "Moving community";
const DESCRIPTION = "taken over by a second AppView";

const pds = new PdsClient({ service: pdsUrl });
const admin = new PdsAdmin(pds.xrpc, { password: adminPassword });
const hosts = new DidDocumentSpaceHostResolver({ plcUrl, fetch: globalThis.fetch });

type IndexedSpace = {
	managingApp: string | null;
	name: string | null;
	description: string | null;
	channels: string[];
	threads: string[];
	roles: Array<{ rkey: string; name: string; permissions: string[]; protected: boolean }>;
	members: Array<{ did: string; roles: string[] }>;
	messages: string[];
};

type SpaceState = {
	policies: Record<string, unknown>;
	records: Record<string, string>;
	host: { cid: string; managingApp: unknown };
};

const serviceOf = (appview: RunningAppview): string => {
	return `${appview.did}#colibri_appview`;
};

const sorted = <T>(values: T[], key: (value: T) => string): T[] => {
	return [...values].sort((x, y) => key(x).localeCompare(key(y)));
};

/** What an AppView's index holds for the Space, in a form two AppViews can be compared on. */
const indexOf = async (ctx: AppContext, community: string): Promise<IndexedSpace> => {
	const { db, tables } = ctx.database;

	const [row] = await db
		.select()
		.from(tables.communities)
		.where(eq(tables.communities.did, community));

	const channels = await db
		.select({ space: tables.channels.space })
		.from(tables.channels)
		.where(eq(tables.channels.community, community));

	const threads = await db
		.select({ space: tables.threads.space })
		.from(tables.threads)
		.where(eq(tables.threads.community, community));

	const roles = await db.select().from(tables.roles).where(eq(tables.roles.community, community));

	const members = await db
		.select()
		.from(tables.members)
		.where(eq(tables.members.community, community));

	const messages = await db
		.select({
			space: tables.messages.space,
			author: tables.messages.author,
			text: tables.messages.text,
		})
		.from(tables.messages)
		.where(eq(tables.messages.community, community));

	return {
		managingApp: row?.managingApp ?? null,
		name: row?.name ?? null,
		description: row?.description ?? null,
		channels: channels.map((channel) => channel.space).sort(),
		threads: threads.map((thread) => thread.space).sort(),
		roles: sorted(
			roles.map((role) => ({
				rkey: role.rkey,
				name: role.name,
				permissions: [...role.permissions].sort(),
				protected: role.protected,
			})),
			(role) => role.rkey,
		),
		members: sorted(
			members.map((entry) => ({ did: entry.did, roles: [...entry.roles].sort() })),
			(entry) => entry.did,
		),
		messages: messages
			.map((message) => `${message.space} ${message.author} ${message.text}`)
			.sort(),
	};
};

/** Every policy, every record the Space account wrote in its spaces, and its public host record. */
const spaceState = async (
	session: PdsSession,
	community: string,
	spaces: readonly string[],
): Promise<SpaceState> => {
	const policies: Record<string, unknown> = {};
	const records: Record<string, string> = {};

	for (const space of spaces) {
		policies[space] = (await pds.getSpace(session, space)).policy;

		let cursor: string | undefined;

		do {
			const page = await pds.listRecords(session, { space, repo: community, cursor });

			for (const record of page.records) {
				records[`${space} ${record.collection}/${record.rkey}`] = record.cid;
			}

			cursor = page.cursor;
		} while (cursor);
	}

	const host = await pds.getPublicRecord<{ cid: string; value: { managingApp?: unknown } }>(
		community,
		COLLECTIONS.communityHost,
		SELF,
	);

	return { policies, records, host: { cid: host.cid, managingApp: host.value.managingApp } };
};

const listedSpaces = async (session: PdsSession, community: string): Promise<string[]> => {
	const types = Object.values(SPACE_TYPES).filter((type) => type !== SPACE_TYPES.actorPreferences);

	const listings = await Promise.all(
		types.map((spaceType) => pds.allSpaces(session, { spaceDid: community, spaceType })),
	);

	return listings.flat().sort();
};

/** A member asking the Space's PDS for a credential, as a client of theirs would. */
const memberCredential = (user: UserFixture, space: string) => {
	const credentials = new SpaceCredentials({
		hosts,
		delegation: (target) => pds.getDelegationToken(user.session, target),
	});

	return credentials.reauthorize(space);
};

const sweepAndDrain = async (appview: RunningAppview, spaces: readonly string[]) => {
	for (const space of spaces) await appview.ctx.sync.sweepSpace(space);

	await appview.ctx.sync.drain();
};

const loggedEvents = (spy: MockInstance, community: string): string[] => {
	return spy.mock.calls
		.filter(([detail]) => (detail as { community?: string } | undefined)?.community === community)
		.map(([, event]) => event as string);
};

describe("taking over a Space whose AppView is gone", () => {
	let a: RunningAppview;
	let b: RunningAppview;
	let owner: UserFixture;
	let member: UserFixture;

	beforeAll(async () => {
		await waitForPds();

		// A cannot reset the Space account's password: the Space lives on a PDS A does not
		// administer, as an adopted Space does. An AppView holding that PDS's admin password
		// resets the password on its first failed login (CommunityCredentials.recover).
		a = await startAppview({ port: 0, plc: true, pdsAdmin: false });
		b = await startAppview({ port: 0, plc: true });
		owner = await createTestUser({ pds, admin }, unique("owner"));
		member = await createTestUser({ pds, admin }, unique("member"));
	}, 180_000);

	afterAll(async () => {
		await a?.close();
		await b?.close();
	});

	describe("a real move", () => {
		let space: UserFixture;
		let community: string;
		let newPassword: string;
		let spaceSession: PdsSession;
		let textChannel: string;
		let voiceChannel: string;
		let extraChannel: string;
		let thread: string;
		let spaces: string[];
		let communityRecord: Record<string, unknown>;
		let onA: IndexedSpace;
		let settled: SpaceState;

		it("runs a Space on A with channels, a thread, a member and history", async () => {
			space = await createTestUser({ pds, admin }, unique("space"));
			community = space.did;

			const adopted = await xrpc(a, owner, `${NS}.community.adopt`, {
				body: {
					did: community,
					identifier: space.handle,
					password: space.password,
					name: NAME,
					description: DESCRIPTION,
				},
			});

			expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);

			const fixed = Object.values(communitySpaces(community));

			await waitFor(async () => {
				await sweepAndDrain(a, fixed);

				return (await a.ctx.loader.authz(community, owner.did)).member ? true : undefined;
			}, "the owner on A");

			const [text] = await pds.allSpaces(space.session, {
				spaceDid: community,
				spaceType: SPACE_TYPES.channelText,
			});

			const [voice] = await pds.allSpaces(space.session, {
				spaceDid: community,
				spaceType: SPACE_TYPES.channelVoice,
			});

			expect(text).toBeDefined();
			expect(voice).toBeDefined();
			textChannel = text as string;
			voiceChannel = voice as string;

			const joined = await xrpc(a, member, `${NS}.community.join`, { body: { community } });

			expect(joined.status, JSON.stringify(joined.body)).toBe(200);
			expect(joined.body.status).toBe("joined");

			await pds.createRecord(member.session, {
				space: textChannel,
				collection: COLLECTIONS.message,
				record: {
					$type: COLLECTIONS.message,
					text: "before the move",
					createdAt: new Date().toISOString(),
				},
			});

			const created = await xrpc(a, owner, `${NS}.channel.create`, {
				body: { community, type: SPACE_TYPES.channelText, name: "extra" },
			});

			expect(created.status, JSON.stringify(created.body)).toBe(200);
			extraChannel = (created.body.channel as { space: string }).space;

			const opened = await xrpc(a, owner, `${NS}.thread.create`, {
				body: { community, channel: textChannel, name: "a thread" },
			});

			expect(opened.status, JSON.stringify(opened.body)).toBe(200);
			thread = (opened.body.thread as { space: string }).space;

			spaces = [...fixed, textChannel, voiceChannel, extraChannel, thread].sort();

			expect(spaces.length).toBeGreaterThanOrEqual(7);
			expect(await listedSpaces(space.session, community)).toEqual(spaces);

			onA = await waitFor(async () => {
				await sweepAndDrain(a, spaces);

				const index = await indexOf(a.ctx, community);

				const complete =
					index.channels.length === 3 &&
					index.threads.length === 1 &&
					index.members.length === 2 &&
					index.messages.some((message) => message.endsWith(" before the move"));

				return complete ? index : undefined;
			}, "A to index the Space");

			const stored = await pds.getRecord<Record<string, unknown>>(space.session, {
				space: communitySpaces(community).profile,
				repo: community,
				collection: COLLECTIONS.community,
				rkey: SELF,
			});

			communityRecord = stored?.value as Record<string, unknown>;

			expect(communityRecord).toMatchObject({ name: NAME, managingApp: a.did });

			const credential = await memberCredential(member, textChannel);

			expect(typeof credential.credential).toBe("string");
		});

		it("goes dark when A stops: the member cannot get a credential", async () => {
			await a.stop();
			a.ctx.sync.pause();

			const refused = await memberCredential(member, textChannel).catch((error: unknown) => error);

			expect(refused).toBeInstanceOf(SpaceCredentialError);
			expect((refused as SpaceCredentialError).reason).toBe("upstream");
			expect(((refused as SpaceCredentialError).cause as XrpcError).code).toBe("UpstreamFailure");
		});

		it("takes the Space over on B after the owner changes its password", async () => {
			newPassword = randomBytes(16).toString("hex");

			await admin.updateAccountPassword(community, newPassword);

			const taken = await xrpc(b, owner, TAKE_OVER, {
				body: { did: community, identifier: space.handle, password: newPassword },
			});

			expect(taken.status, JSON.stringify(taken.body)).toBe(200);

			expect(taken.body.community).toMatchObject({
				did: community,
				managingApp: b.did,
				name: NAME,
				description: DESCRIPTION,
			});
		});

		it("names B in every managed policy, the community record and the host record", async () => {
			spaceSession = await pds.login({ identifier: space.handle, password: newPassword });

			for (const uri of spaces) {
				const { policy } = await pds.getSpace(spaceSession, uri);

				expect(policy, uri).toMatchObject({ $type: MANAGED, managingApp: serviceOf(b) });
			}

			const stored = await pds.getRecord<Record<string, unknown>>(spaceSession, {
				space: communitySpaces(community).profile,
				repo: community,
				collection: COLLECTIONS.community,
				rkey: SELF,
			});

			expect(stored?.value).toEqual({ ...communityRecord, managingApp: b.did });

			const host = await pds.getPublicRecord<{ value: { managingApp?: string } }>(
				community,
				COLLECTIONS.communityHost,
				SELF,
			);

			expect(host.value.managingApp).toBe(b.did);
		});

		it("rebuilds B's index: channels, thread, roles, members and history", async () => {
			const expected: IndexedSpace = { ...onA, managingApp: b.did };
			let latest = await indexOf(b.ctx, community);

			await waitFor(async () => {
				await b.ctx.sync.drain();
				latest = await indexOf(b.ctx, community);

				return JSON.stringify(latest) === JSON.stringify(expected) ? true : undefined;
			}, "B's index to match A's").catch(() => null);

			expect(latest).toEqual(expected);
			expect(latest.channels).toEqual([textChannel, voiceChannel, extraChannel].sort());
			expect(latest.threads).toEqual([thread]);
			expect(latest.roles.map((role) => role.name).sort()).toEqual(["Members", "Owner"]);

			expect(latest.members.map((entry) => entry.did).sort()).toEqual(
				[owner.did, member.did].sort(),
			);

			expect(latest.messages).toContain(`${textChannel} ${member.did} before the move`);
		});

		it("lets the member read history through B and post again", async () => {
			const credential = await memberCredential(member, textChannel);

			expect(typeof credential.credential).toBe("string");

			const listed = await xrpc(b, member, `${NS}.channel.listMessages`, {
				params: { channel: textChannel },
			});

			expect(listed.status, JSON.stringify(listed.body)).toBe(200);

			expect((listed.body.messages as Array<{ text: string }>).map((m) => m.text)).toContain(
				"before the move",
			);

			await pds.createRecord(member.session, {
				space: textChannel,
				collection: COLLECTIONS.message,
				record: {
					$type: COLLECTIONS.message,
					text: "after the move",
					createdAt: new Date().toISOString(),
				},
			});

			await waitFor(async () => {
				await b.ctx.sync.drain();

				const { messages } = await indexOf(b.ctx, community);

				return messages.includes(`${textChannel} ${member.did} after the move`) ? true : undefined;
			}, "B to index the message written after the move");

			const relisted = await xrpc(b, member, `${NS}.channel.listMessages`, {
				params: { channel: textChannel },
			});

			expect((relisted.body.messages as Array<{ text: string }>).map((m) => m.text)).toContain(
				"after the move",
			);
		});

		it("is inspected and verified by colibri-rehome without problems", async () => {
			const printed: string[] = [];

			const deps: Deps = {
				resolveDid: async (value) => value,
				pdsFor: async () => pds,
				appviewEndpoint: async () => b.url,
				appPasswords: async () => [],
				fetch: globalThis.fetch,
				out: (line) => printed.push(line),
			};

			const login = { identifier: space.handle, password: newPassword };

			const found = await inventory(deps, { space: community, ...login });

			expect(found.spaces.length).toBeGreaterThanOrEqual(spaces.length);

			for (const entry of found.spaces) {
				expect(entry.policy, entry.uri).toMatchObject({ managingApp: serviceOf(b) });
			}

			expect(printed.join("\n")).toContain("This account is a community Space.");
			expect(printed.join("\n")).not.toContain(newPassword);

			expect(await verify(deps, { space: community, expect: b.did, spaceLogin: login })).toEqual(
				[],
			);

			expect(
				await verify(deps, { space: community, expect: a.did, spaceLogin: login }),
			).not.toEqual([]);
		});

		describe("when A comes back", () => {
			let info: MockInstance;
			let warn: MockInstance;

			const restartA = async () => {
				info.mockClear();
				warn.mockClear();

				await backfillHostRecords(a.ctx);
				await healOwnerRolePermissions(a.ctx);
				await healCategoryOrders(a.ctx);
			};

			beforeAll(async () => {
				settled = await spaceState(spaceSession, community, spaces);

				expect(settled.host.managingApp).toBe(b.did);

				// Give each startup writer something to write, as a newer release of A would (a
				// permission the owner role lacks, a category order to repair), so that "nothing
				// changed" means a write was stopped rather than never attempted.
				const { primary, tables } = a.ctx.database;
				const ownerRole = onA.roles.find((role) => role.protected);

				expect(ownerRole).toBeDefined();

				await primary
					.update(tables.roles)
					.set({ permissions: (ownerRole?.permissions ?? []).slice(1) })
					.where(
						and(
							eq(tables.roles.community, community),
							eq(tables.roles.rkey, ownerRole?.rkey as string),
						),
					);

				await primary
					.update(tables.categories)
					.set({ channelOrder: [] })
					.where(eq(tables.categories.community, community));

				info = vi.spyOn(a.ctx.log, "info");
				warn = vi.spyOn(a.ctx.log, "warn");
			});

			afterAll(() => {
				info?.mockRestore();
				warn?.mockRestore();
			});

			it("an unpatched A, whose stored password no longer works, writes nothing", async () => {
				// A restarted process holds no session from before the password change.
				a.ctx.credentials.evict(community);

				await restartA();

				expect(await spaceState(spaceSession, community, spaces)).toEqual(settled);
				expect(loggedEvents(warn, community)).toContain("federation.hostRecordFailed");
				expect(loggedEvents(warn, community)).toContain("heal.ownerPermissionsFailed");
				expect(loggedEvents(warn, community)).toContain("heal.categoryOrderFailed");

				expect(loggedEvents(info, community)).not.toContain("federation.hostRecordSkipped");
			});

			it("a patched A with working credentials skips the Space", async () => {
				const stored = await a.ctx.credentials.describe(community);

				await a.ctx.credentials.store({
					community,
					pdsEndpoint: stored?.pdsEndpoint as string,
					identifier: space.handle,
					password: newPassword,
					source: "registered",
				});

				await restartA();

				expect(await spaceState(spaceSession, community, spaces)).toEqual(settled);

				expect(loggedEvents(info, community)).toEqual(
					expect.arrayContaining([
						"federation.hostRecordSkipped",
						"heal.ownerPermissionsSkipped",
						"heal.categoryOrdersSkipped",
					]),
				);
			});
		});

		it("converges when taken over again, changing nothing", async () => {
			const again = await xrpc(b, owner, TAKE_OVER, {
				body: { did: community, identifier: space.handle, password: newPassword },
			});

			expect(again.status, JSON.stringify(again.body)).toBe(200);
			expect(again.body.community).toMatchObject({ did: community, managingApp: b.did });
			expect(await spaceState(spaceSession, community, spaces)).toEqual(settled);
		});
	});

	describe("refusals and variants", () => {
		const adoptOnA = async (options: { discoverable?: boolean } = {}) => {
			const account = await createTestUser({ pds, admin }, unique("space"));

			const provisioned = await a.ctx.provisioner.adopt({
				did: account.did,
				pdsEndpoint: await a.ctx.hosts.hostFor(account.did),
				identifier: account.handle,
				password: account.password,
				name: NAME,
				creator: owner.did,
				...options,
			});

			return { account, provisioned };
		};

		const policiesOf = async (session: PdsSession, community: string) => {
			const spaces = await listedSpaces(session, community);

			return Promise.all(spaces.map(async (uri) => (await pds.getSpace(session, uri)).policy));
		};

		it("keeps a discoverable Space's public profile a memberspace with publicRead", async () => {
			const { account } = await adoptOnA({ discoverable: true });
			const profile = communitySpaces(account.did).profile;

			const taken = await xrpc(b, owner, TAKE_OVER, {
				body: { did: account.did, identifier: account.handle, password: account.password },
			});

			expect(taken.status, JSON.stringify(taken.body)).toBe(200);

			const { policy } = await pds.getSpace(account.session, profile);

			expect(policy).toMatchObject({ $type: MEMBER_POLICY, publicRead: true });

			for (const uri of await listedSpaces(account.session, account.did)) {
				if (uri === profile) continue;

				expect((await pds.getSpace(account.session, uri)).policy, uri).toMatchObject({
					$type: MANAGED,
					managingApp: serviceOf(b),
				});
			}
		});

		it("refuses a caller who is only a member", async () => {
			const { account, provisioned } = await adoptOnA();

			await pds.putRecord(account.session, {
				space: communitySpaces(account.did).members,
				collection: COLLECTIONS.member,
				rkey: member.did,
				record: {
					$type: COLLECTIONS.member,
					subject: member.did,
					roles: [provisioned.memberRole],
					joinedAt: new Date().toISOString(),
				},
			});

			const before = await policiesOf(account.session, account.did);

			const refused = await xrpc(b, member, TAKE_OVER, {
				body: { did: account.did, identifier: account.handle, password: account.password },
			});

			expect(refused.status).toBe(400);
			expect(refused.body.error).toBe("Forbidden");
			expect(await b.ctx.credentials.has(account.did)).toBe(false);
			expect(await policiesOf(account.session, account.did)).toEqual(before);
		});

		it("moves a Space through colibri-rehome's takeover with the real wiring and an owner app password", async () => {
			const { account } = await adoptOnA();
			const newPassword = randomBytes(16).toString("hex");

			await admin.updateAccountPassword(account.did, newPassword);

			const { password: appPassword } = await owner.session.run((auth) =>
				pds.xrpc.procedure<{ password: string }>(
					"com.atproto.server.createAppPassword",
					{ name: "rehome-test" },
					auth,
				),
			);

			const printed: string[] = [];

			// B's DID document names host.docker.internal so the PDS container can reach it. From the
			// host running this test, that is the loopback address. Nothing else is changed. The
			// endpoint the CLI checks is still the plain http host.docker.internal one, hence the flag.
			const hostFetch: typeof fetch = (input, init) => {
				const url = input instanceof Request ? input.url : String(input);

				return globalThis.fetch(url.replace("//host.docker.internal:", "//127.0.0.1:"), init);
			};

			const deps = realDeps({
				plcUrl,
				fetch: hostFetch,
				out: (line) => printed.push(line),
			});

			const spaceLogin = { identifier: account.handle, password: newPassword };
			const ownerLogin = { identifier: owner.did, password: appPassword };

			const result = await takeover(deps, {
				space: account.did,
				to: b.did,
				apply: true,
				passwordChanged: true,
				allowInsecureAppview: true,
				spaceLogin,
				ownerLogin,
			});

			expect(result).toBe("moved");

			expect(printed).toContain(
				`The Space account's login will be sent to http://host.docker.internal:${new URL(b.url).port}`,
			);

			const problems = await verify(deps, { space: account.did, expect: b.did, spaceLogin });

			expect(problems).toEqual([]);

			const session = await pds.login(spaceLogin);

			for (const policy of await policiesOf(session, account.did)) {
				expect(policy).toMatchObject({ managingApp: serviceOf(b) });
			}

			const output = printed.join("\n");

			for (const secret of [
				spaceLogin.identifier,
				spaceLogin.password,
				ownerLogin.identifier,
				ownerLogin.password,
			]) {
				expect(output).not.toContain(secret);
			}
		});

		it("refuses a wrong password and keeps no credentials", async () => {
			const { account } = await adoptOnA();
			const before = await policiesOf(account.session, account.did);

			const refused = await xrpc(b, owner, TAKE_OVER, {
				body: { did: account.did, identifier: account.handle, password: "not-the-password" },
			});

			expect(refused.status).toBe(400);
			expect(refused.body.error).toBe("CredentialsRejected");
			expect(await b.ctx.credentials.has(account.did)).toBe(false);
			expect(await policiesOf(account.session, account.did)).toEqual(before);
		});
	});
});
