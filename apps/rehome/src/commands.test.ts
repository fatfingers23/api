import { COLLECTIONS, communitySpaces, SPACE_TYPES } from "@colibri-social/lexicons";
import type { PdsClient, SpacePolicy } from "@colibri-social/space";
import { XrpcError } from "@colibri-social/space";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
	type Deps,
	inventory,
	OutcomeUnknownError,
	RefusedError,
	readPositionals,
	takeover,
	UsageError,
	verify,
} from "./commands.js";

const SPACE = "did:plc:space";
const OWNER = "did:plc:owner";
const A = "did:web:a.test";
const B = "did:web:b.test";
const B_ENDPOINT = "https://b.test";

const SPACE_ID = "space-ident-q7x.test";
const SPACE_PW = "space-pass-Zk93-secret";
const OWNER_ID = "owner-ident-m4t.test";
const OWNER_PW = "owner-pass-Hv27-secret";
const SECRETS = [SPACE_ID, SPACE_PW, OWNER_ID, OWNER_PW];

const spaceLogin = { identifier: SPACE_ID, password: SPACE_PW };
const ownerLogin = { identifier: OWNER_ID, password: OWNER_PW };

const uris = communitySpaces(SPACE);
const channel = `at:space/${SPACE}/${SPACE_TYPES.channelText}/c1`;
const personal = `at:space/${SPACE}/${SPACE_TYPES.channelThread}/t1`;

const managed = (app: string): SpacePolicy => {
	return { $type: "com.atproto.managedspace.policy", managingApp: `${app}#colibri_appview` };
};

const memberspace = { $type: "com.atproto.memberspace.policy" } as SpacePolicy;

type World = {
	policies: Record<string, SpacePolicy>;
	community: Record<string, unknown> | null;
	host: { managingApp: string } | null;
	categories: Array<{ rkey: string; value: Record<string, unknown> }>;
};

let world: World;
let printed: string[];
let calls: string[];
let endpoint: string;
let fetchMock: ReturnType<typeof vi.fn>;
let spaceLoginMock: ReturnType<typeof vi.fn>;
let ownerLoginMock: ReturnType<typeof vi.fn>;
let serviceAuth: ReturnType<typeof vi.fn>;
let spaceQuery: ReturnType<typeof vi.fn>;
let appPasswords: Mock<Deps["appPasswords"]>;
let sessionDid: string;
let spaceCallError: Error | null;

const session = (did: string) => {
	return { did, handle: "x", run: (call: (auth: unknown) => unknown) => call({ kind: "bearer" }) };
};

const seedCommunity = (app: string) => {
	world = {
		policies: {
			[uris.profile]: managed(app),
			[uris.configuration]: managed(app),
			[uris.members]: managed(app),
			[uris.moderation]: managed(app),
			[channel]: managed(app),
			[personal]: memberspace,
		},
		community: { name: "Moving", managingApp: app },
		host: { managingApp: app },
		categories: [
			{ rkey: "3lkcattext", value: { name: "Text channels", channelOrder: ["c1"] } },
			{ rkey: "3lkcatvoice", value: { name: "Voice channels", channelOrder: [] } },
		],
	};
};

const STAFF_OVERRIDES = [{ role: "3lkrolemember", deny: ["channel.view"] }];

const spacePds = (): PdsClient => {
	const guard = () => {
		if (spaceCallError) throw spaceCallError;
	};

	return {
		login: spaceLoginMock,
		xrpc: { query: spaceQuery },
		allSpaces: async (_s: unknown, filter: { spaceType: string }) => {
			guard();

			return Object.keys(world.policies).filter((uri) => uri.includes(`/${filter.spaceType}/`));
		},
		getSpace: async (_s: unknown, space: string) => {
			const policy = world.policies[space];

			if (!policy) throw new XrpcError(404, "SpaceNotFound", "gone", "getSpace");

			return { space, policy };
		},
		getRecord: async (_s: unknown, params: { collection: string }) => {
			if (params.collection !== COLLECTIONS.community || !world.community) return null;

			return { cid: "c", value: world.community };
		},
		getPublicRecord: async () => {
			if (!world.host) throw new XrpcError(400, "RecordNotFound", "none", "getRecord");

			return { value: world.host };
		},
		listRecords: async (_s: unknown, params: { space: string; collection: string }) => {
			guard();

			if (!world.policies[params.space]) {
				throw new XrpcError(400, "SpaceNotFound", "gone", "listRecords");
			}

			const records = params.collection === COLLECTIONS.category ? world.categories : [];

			return {
				records: records.map(({ rkey, value }) => ({
					collection: params.collection,
					rkey,
					cid: "c",
					value,
				})),
			};
		},
	} as unknown as PdsClient;
};

const ownerPds = (): PdsClient => {
	return { login: ownerLoginMock, xrpc: { query: serviceAuth } } as unknown as PdsClient;
};

const deps = (): Deps => {
	return {
		pdsFor: async (did) => {
			calls.push(`pdsFor ${did}`);

			return did === OWNER ? ownerPds() : spacePds();
		},
		resolveDid: async (value) => {
			calls.push(`resolveDid ${value}`);

			return value.startsWith("did:") ? value : value === "space.test" ? SPACE : OWNER;
		},
		appviewEndpoint: async (did) => {
			calls.push(`appviewEndpoint ${did}`);

			return endpoint;
		},
		appPasswords,
		fetch: fetchMock as unknown as typeof fetch,
		out: (line) => printed.push(line),
	};
};

const json = (status: number, body: unknown) => {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
};

const takeoverInput = (overrides: Partial<Parameters<typeof takeover>[1]> = {}) => {
	return {
		space: "space.test",
		to: B,
		apply: false,
		passwordChanged: false,
		spaceLogin,
		ownerLogin,
		...overrides,
	};
};

const everything = () => {
	return printed.join("\n");
};

const refusal = async (run: () => Promise<unknown>): Promise<RefusedError> => {
	const error = await run().then(
		() => null,
		(thrown: unknown) => thrown,
	);

	expect(error).toBeInstanceOf(RefusedError);

	return error as RefusedError;
};

beforeEach(() => {
	printed = [];
	calls = [];
	endpoint = B_ENDPOINT;
	sessionDid = SPACE;
	spaceCallError = null;
	seedCommunity(A);

	fetchMock = vi.fn(async () => json(200, { community: { did: SPACE, managingApp: B } }));
	spaceLoginMock = vi.fn(async () => session(sessionDid));
	ownerLoginMock = vi.fn(async () => session(OWNER));
	serviceAuth = vi.fn(async () => ({ token: "service-token" }));
	spaceQuery = vi.fn(async () => ({ token: "space-service-token" }));
	appPasswords = vi.fn<Deps["appPasswords"]>(async () => []);
});

describe("inventory", () => {
	it("prints one line per space with its type, policy type and managing app, then the two records", async () => {
		const found = await inventory(deps(), { space: "space.test", ...spaceLogin });

		expect(found.spaces).toHaveLength(6);

		const lines = printed.filter((line) => line.includes("at:space/"));

		expect(lines).toHaveLength(6);

		const channelLine = lines.find((line) => line.includes(channel)) as string;

		expect(channelLine).toContain(SPACE_TYPES.channelText);
		expect(channelLine).toContain("com.atproto.managedspace.policy");
		expect(channelLine).toContain(`${A}#colibri_appview`);

		const personalLine = lines.find((line) => line.includes(personal)) as string;

		expect(personalLine).toContain("com.atproto.memberspace.policy");
		expect(personalLine).not.toContain("colibri_appview");

		expect(everything()).toMatch(/community record.*managingApp.*did:web:a\.test/);
		expect(everything()).toMatch(/community\.host record.*did:web:a\.test/);
		expect(everything()).toMatch(/is a community/i);
	});

	it("says the account is not a community when it lacks the four community spaces", async () => {
		world = { policies: {}, community: null, host: null, categories: [] };

		await inventory(deps(), { space: "space.test", ...spaceLogin });

		expect(everything()).toMatch(/not a community/i);
		expect(everything()).toMatch(/community record.*none/i);
	});

	it("refuses and names the full account password when the space calls are out of scope", async () => {
		spaceCallError = new XrpcError(400, "InvalidToken", "Bad token scope", "listSpaces");

		const error = await refusal(() => inventory(deps(), { space: "space.test", ...spaceLogin }));

		expect(error.message).toMatch(/full account password/i);
		expect(error.message).toMatch(/app password/i);
	});

	it("does not report an expired token as an app password problem", async () => {
		spaceCallError = new XrpcError(400, "InvalidToken", "Token has expired", "listSpaces");

		const error = await inventory(deps(), { space: "space.test", ...spaceLogin }).catch(
			(thrown: unknown) => thrown,
		);

		expect(error).toBe(spaceCallError);
		expect((error as Error).message).not.toMatch(/app password/i);
	});

	it("lists each category and says it carries no permission overrides", async () => {
		await inventory(deps(), { space: "space.test", ...spaceLogin });

		const text = everything();

		expect(text).toMatch(/Text channels.*3lkcattext.*no permission overrides/);
		expect(text).toMatch(/Voice channels.*3lkcatvoice.*no permission overrides/);
		expect(text).not.toMatch(/warning/i);
	});

	it("warns about the categories that carry permission overrides, naming them", async () => {
		world.categories.push({
			rkey: "3lkcatstaff",
			value: { name: "Staff", channelOrder: [], permissionOverrides: STAFF_OVERRIDES },
		});

		await inventory(deps(), { space: "space.test", ...spaceLogin });

		const text = everything();

		expect(text).toMatch(/Staff.*3lkcatstaff.*carries permission overrides/);

		const warning = text.slice(text.search(/warning/i));

		expect(warning).toContain("Staff");
		expect(warning).not.toContain("Text channels");
		expect(warning).toMatch(/refused for good/i);
		expect(warning).toMatch(/admitted and shown/i);
	});

	it("refuses when the Space account rejects the sign-in", async () => {
		spaceLoginMock.mockRejectedValue(
			new XrpcError(401, "AuthenticationRequired", "Invalid identifier or password", "x"),
		);

		const error = await refusal(() => inventory(deps(), { space: "space.test", ...spaceLogin }));

		expect(error.message).toMatch(/sign.in/i);
		expect(error.message).toContain("Invalid identifier or password");
	});

	it("refuses when the account signed in is not the Space", async () => {
		sessionDid = "did:plc:someoneelse";

		const error = await refusal(() => inventory(deps(), { space: "space.test", ...spaceLogin }));

		expect(error.message).toContain(SPACE);
		expect(error.message).toContain("did:plc:someoneelse");
	});
});

describe("takeover", () => {
	it("without apply prints the plan and returns planned without calling the AppView", async () => {
		const result = await takeover(deps(), takeoverInput());

		expect(result).toBe("planned");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(ownerLoginMock).not.toHaveBeenCalled();
		expect(serviceAuth).not.toHaveBeenCalled();

		const text = everything();

		for (const uri of [uris.profile, uris.configuration, uris.members, uris.moderation, channel]) {
			expect(text).toContain(uri);
		}

		expect(text).toMatch(/would repoint 5 /i);
		expect(text).toContain(personal);
		expect(text).toMatch(/left alone.*not managed|not managed.*left alone/is);
		expect(text).toMatch(/community record.*would change/i);
		expect(text).toMatch(/community\.host record.*would change/i);
	});

	it("says what is already done when the Space already names the new AppView", async () => {
		seedCommunity(B);

		await takeover(deps(), takeoverInput());

		expect(everything()).toMatch(/nothing to repoint/i);
		expect(everything()).toMatch(/community record.*already/i);
	});

	it("refuses to apply without the password change, explains why, and makes no request", async () => {
		const error = await refusal(() => takeover(deps(), takeoverInput({ apply: true })));

		expect(error.message).toMatch(/old password/i);
		expect(error.message).toMatch(/reset/i);
		expect(error.message).toMatch(/email/i);
		expect(error.message).toMatch(/app passwords?/i);
		expect(error.message).toMatch(/two hours/i);
		expect(error.message).toContain("--password-changed");

		expect(fetchMock).not.toHaveBeenCalled();
		expect(ownerLoginMock).not.toHaveBeenCalled();
		expect(serviceAuth).not.toHaveBeenCalled();
	});

	it("refuses to take over an account that is not a community, before any request to the AppView", async () => {
		world = { policies: {}, community: null, host: null, categories: [] };

		const error = await refusal(() =>
			takeover(deps(), takeoverInput({ apply: true, passwordChanged: true })),
		);

		expect(error.message).toMatch(/not a community/i);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	describe("with apply and the password changed", () => {
		const apply = () => {
			return takeover(deps(), takeoverInput({ apply: true, passwordChanged: true }));
		};

		it("gets a service token from the owner's PDS and posts the takeover to the resolved endpoint", async () => {
			const result = await apply();

			expect(result).toBe("moved");

			expect(ownerLoginMock).toHaveBeenCalledWith({ identifier: OWNER_ID, password: OWNER_PW });

			expect(serviceAuth).toHaveBeenCalledWith(
				"com.atproto.server.getServiceAuth",
				{ aud: `${B}#colibri_appview`, lxm: "social.colibri.beta.community.takeOver" },
				expect.anything(),
			);

			expect(calls).toContain(`appviewEndpoint ${B}`);
			expect(calls).toContain(`pdsFor ${OWNER}`);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

			expect(url).toBe(`${B_ENDPOINT}/xrpc/social.colibri.beta.community.takeOver`);
			expect(init.method).toBe("POST");

			expect(new Headers(init.headers).get("authorization")).toBe("Bearer service-token");
			expect(new Headers(init.headers).get("content-type")).toBe("application/json");

			expect(JSON.parse(init.body as string)).toEqual({
				did: SPACE,
				identifier: SPACE_ID,
				password: SPACE_PW,
			});

			expect(everything()).toMatch(/moved/i);
			expect(everything()).toContain("verify");
		});

		it("surfaces the error and message of an XRPC error answer", async () => {
			fetchMock.mockResolvedValue(json(403, { error: "Forbidden", message: "not an owner here" }));

			const error = await refusal(apply);

			expect(error.message).toContain("Forbidden");
			expect(error.message).toContain("not an owner here");
		});

		it("refuses with the status when the answer is not XRPC JSON", async () => {
			fetchMock.mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 }));

			const error = await refusal(apply);

			expect(error.message).toContain("502");
		});

		it("reports a move that is still indexing as done, not refused", async () => {
			fetchMock.mockResolvedValue(
				json(400, { error: "IndexingPending", message: "indexing is still running" }),
			);

			const result = await apply();

			expect(result).toBe("indexing");

			const text = everything();

			expect(text).toMatch(/moved/i);
			expect(text).toMatch(/still indexing/i);
			expect(text).toContain(`colibri-rehome verify space.test --expect ${B}`);
			expect(text).not.toMatch(/refused/i);
		});

		it.each([
			["the AppView cannot be reached", new TypeError("fetch failed")],
			["the request times out", new DOMException("The operation timed out.", "TimeoutError")],
		])("says the outcome is unknown when %s", async (_case, failure) => {
			fetchMock.mockRejectedValue(failure);

			const error = await apply().catch((thrown: unknown) => thrown);

			expect(error).toBeInstanceOf(OutcomeUnknownError);
			expect((error as Error).message).toContain(B_ENDPOINT);
			expect((error as Error).message).toContain(failure.message);
			expect((error as Error).message).toMatch(/outcome is unknown/i);
			expect((error as Error).message).toMatch(/again is safe/i);
			expect((error as Error).message).toContain(`colibri-rehome verify space.test --expect ${B}`);
		});

		it("gives the takeover request a five minute timeout", async () => {
			const timeout = vi.spyOn(AbortSignal, "timeout");

			try {
				await apply();

				expect(timeout).toHaveBeenCalledWith(5 * 60 * 1000);

				const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];

				expect(init.signal).toBe(timeout.mock.results[0]?.value);
			} finally {
				timeout.mockRestore();
			}
		});

		it("refuses when the owner's PDS rejects the sign-in", async () => {
			ownerLoginMock.mockRejectedValue(
				new XrpcError(401, "AuthenticationRequired", "Invalid identifier or password", "x"),
			);

			const error = await refusal(apply);

			expect(error.message).toMatch(/owner/i);
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	describe("where the Space account's login is sent", () => {
		const sentTo = (target: string) => {
			return `The Space account's login will be sent to ${target}`;
		};

		const apply = (overrides: Partial<Parameters<typeof takeover>[1]> = {}) => {
			return takeover(deps(), takeoverInput({ apply: true, passwordChanged: true, ...overrides }));
		};

		const expectNoRequest = () => {
			expect(fetchMock).not.toHaveBeenCalled();
			expect(ownerLoginMock).not.toHaveBeenCalled();
			expect(serviceAuth).not.toHaveBeenCalled();
		};

		it("names the endpoint in plan mode", async () => {
			await takeover(deps(), takeoverInput());

			expect(printed).toContain(sentTo(B_ENDPOINT));
		});

		it("names the endpoint before anything is sent, when applying", async () => {
			let printedBeforeSending: string[] = [];

			fetchMock.mockImplementation(async () => {
				printedBeforeSending = [...printed];

				return json(200, { community: { did: SPACE, managingApp: B } });
			});

			await apply();

			expect(printedBeforeSending).toContain(sentTo(B_ENDPOINT));
		});

		it("sends to an https endpoint", async () => {
			expect(await apply()).toBe("moved");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("refuses plain http to a host that is not loopback, without making any request", async () => {
			endpoint = "http://b.example:2584";

			const error = await refusal(() => apply());

			expect(error.message).toContain(endpoint);
			expect(error.message).toContain("--allow-insecure-appview");
			expectNoRequest();
		});

		it("warns about plain http in plan mode and still plans", async () => {
			endpoint = "http://b.example:2584";

			expect(await takeover(deps(), takeoverInput())).toBe("planned");
			expect(printed).toContain(sentTo(endpoint));
			expect(everything()).toMatch(/warning.*http.*--allow-insecure-appview/i);
		});

		it.each(["http://localhost:2584", "http://127.0.0.1:2584", "http://[::1]:2584"])(
			"sends over plain http to the loopback host %s",
			async (loopback) => {
				endpoint = loopback;

				expect(await apply()).toBe("moved");

				const [url] = fetchMock.mock.calls[0] as [string];

				expect(url).toBe(`${loopback}/xrpc/social.colibri.beta.community.takeOver`);
			},
		);

		it("sends over plain http to another host with --allow-insecure-appview", async () => {
			endpoint = "http://b.example:2584";

			expect(await apply({ allowInsecureAppview: true })).toBe("moved");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("refuses an endpoint that is neither https nor http, even with the flag", async () => {
			endpoint = "ftp://b.example";

			await refusal(() => apply({ allowInsecureAppview: true }));

			expectNoRequest();
		});
	});

	describe("categories that carry permission overrides", () => {
		const addStaff = () => {
			world.categories.push({
				rkey: "3lkcatstaff",
				value: { name: "Staff", channelOrder: [], permissionOverrides: STAFF_OVERRIDES },
			});
		};

		it("plans without a warning when no category carries overrides", async () => {
			await takeover(deps(), takeoverInput());

			expect(everything()).toMatch(/Text channels.*no permission overrides/);
			expect(everything()).not.toMatch(/warning/i);
		});

		it("warns in the plan, naming the categories", async () => {
			addStaff();

			expect(await takeover(deps(), takeoverInput())).toBe("planned");

			const text = everything();
			const warning = text.slice(text.search(/warning/i));

			expect(warning).toContain("Staff");
			expect(warning).not.toContain("Text channels");
			expect(warning).toContain("--accept-category-override-risk");
		});

		it("refuses to apply without --accept-category-override-risk, without making any request", async () => {
			addStaff();

			const error = await refusal(() =>
				takeover(deps(), takeoverInput({ apply: true, passwordChanged: true })),
			);

			expect(error.message).toContain("Staff");
			expect(error.message).toContain("--accept-category-override-risk");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(ownerLoginMock).not.toHaveBeenCalled();
			expect(serviceAuth).not.toHaveBeenCalled();
		});

		it("applies with --accept-category-override-risk", async () => {
			addStaff();

			const result = await takeover(
				deps(),
				takeoverInput({ apply: true, passwordChanged: true, acceptCategoryOverrideRisk: true }),
			);

			expect(result).toBe("moved");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});
	});

	describe("app passwords on the Space account", () => {
		const created = "2026-03-04T05:06:07.000Z";

		it("lists each one by name and creation date, in plan mode", async () => {
			appPasswords.mockResolvedValue([
				{ name: "old-appview", createdAt: created },
				{ name: "other", createdAt: "2026-05-01T00:00:00.000Z" },
			]);

			await takeover(deps(), takeoverInput());

			const text = everything();

			expect(text).toMatch(/app passwords?/i);
			expect(text).toContain("old-appview");
			expect(text).toContain(created);
			expect(text).toContain("other");
			expect(text).toMatch(/revoke/i);
			expect(text).toMatch(/survive/i);
		});

		it("warns the same way when applying", async () => {
			appPasswords.mockResolvedValue([{ name: "old-appview", createdAt: created }]);

			await takeover(deps(), takeoverInput({ apply: true, passwordChanged: true }));

			expect(everything()).toContain("old-appview");
		});

		it("is called with the Space account's session and prints nothing when there are none", async () => {
			await takeover(deps(), takeoverInput());

			expect(appPasswords).toHaveBeenCalledTimes(1);
			expect(everything()).not.toMatch(/app password/i);
		});

		it("prints a warning and carries on when listing fails", async () => {
			appPasswords.mockRejectedValue(new Error("listing exploded"));

			const result = await takeover(deps(), takeoverInput());

			expect(result).toBe("planned");
			expect(everything()).toMatch(/could not list/i);
			expect(everything()).toContain("listing exploded");
			expect(everything()).toMatch(/revoke/i);
		});
	});

	it("never prints a secret", async () => {
		appPasswords.mockResolvedValue([{ name: "n", createdAt: "2026-01-01T00:00:00.000Z" }]);

		await takeover(deps(), takeoverInput());
		await takeover(deps(), takeoverInput({ apply: true, passwordChanged: true }));

		const failures: string[] = [];

		fetchMock.mockResolvedValue(json(401, { error: "CredentialsRejected", message: "no" }));

		failures.push(
			(await refusal(() => takeover(deps(), takeoverInput({ apply: true, passwordChanged: true }))))
				.message,
		);

		failures.push((await refusal(() => takeover(deps(), takeoverInput({ apply: true })))).message);

		for (const secret of SECRETS) {
			expect(everything(), secret).not.toContain(secret);
			expect(failures.join("\n"), secret).not.toContain(secret);
		}
	});
});

describe("verify", () => {
	const run = () => {
		return verify(deps(), { space: "space.test", expect: B, spaceLogin });
	};

	it("returns no problems when every policy, both records and getCommunity name the expected AppView", async () => {
		seedCommunity(B);

		expect(await run()).toEqual([]);
	});

	it("asks B for the community with a service token from the Space account", async () => {
		seedCommunity(B);

		await run();

		expect(spaceQuery).toHaveBeenCalledWith(
			"com.atproto.server.getServiceAuth",
			{ aud: `${B}#colibri_appview`, lxm: "social.colibri.beta.community.getCommunity" },
			expect.anything(),
		);

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

		expect(url).toBe(
			`${B_ENDPOINT}/xrpc/social.colibri.beta.community.getCommunity?community=${encodeURIComponent(SPACE)}`,
		);

		expect(new Headers(init.headers).get("authorization")).toBe("Bearer space-service-token");
	});

	it("returns a problem line for each managed policy that names another app", async () => {
		seedCommunity(B);
		world.policies[uris.members] = managed(A);
		world.policies[channel] = managed(A);

		const problems = await run();

		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain(uris.members);
		expect(problems.join("\n")).toContain(channel);
		expect(problems.join("\n")).toContain(A);
	});

	it("does not count member or personal policies", async () => {
		seedCommunity(B);

		expect(world.policies[personal]).toBe(memberspace);
		expect(await run()).toEqual([]);
	});

	it("returns a problem when the community record names another app", async () => {
		seedCommunity(B);
		world.community = { name: "Moving", managingApp: A };

		const problems = await run();

		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/community record/i);
		expect(problems[0]).toContain(A);
	});

	it("returns a problem when the community.host record names another app or is missing", async () => {
		seedCommunity(B);
		world.host = { managingApp: A };

		expect((await run())[0]).toMatch(/community\.host/i);

		world.host = null;

		expect((await run())[0]).toMatch(/community\.host.*no|missing/i);
	});

	it("returns a problem when getCommunity fails on B", async () => {
		seedCommunity(B);
		fetchMock.mockResolvedValue(json(404, { error: "CommunityNotFound", message: "no such one" }));

		const problems = await run();

		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/getCommunity/);
		expect(problems[0]).toContain("CommunityNotFound");
	});

	it("returns a problem when B cannot be reached", async () => {
		seedCommunity(B);
		fetchMock.mockRejectedValue(new TypeError("fetch failed"));

		const problems = await run();

		expect(problems[0]).toMatch(/getCommunity/);
		expect(problems[0]).toContain("fetch failed");
	});

	it("never prints a secret", async () => {
		seedCommunity(A);

		const problems = await run();

		for (const secret of SECRETS) {
			expect(everything()).not.toContain(secret);
			expect(problems.join("\n")).not.toContain(secret);
		}
	});
});

describe("verify, a malformed getCommunity answer", () => {
	const run = () => {
		return verify(deps(), { space: "space.test", expect: B, spaceLogin });
	};

	it.each([
		["omits managingApp", { did: SPACE }],
		["gives a managingApp that is not a string", { did: SPACE, managingApp: 7 }],
	])("returns a problem when the answer %s", async (_name, community) => {
		seedCommunity(B);
		fetchMock.mockResolvedValue(json(200, { community }));

		const problems = await run();

		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/getCommunity.*managingApp/);
	});
});

describe("readPositionals", () => {
	it("returns the command and the space", () => {
		expect(readPositionals(["verify", "space.test"])).toEqual({
			command: "verify",
			space: "space.test",
		});
	});

	it("counts stray arguments without repeating them", () => {
		const stray = "hunter2-typed-by-mistake";

		const thrown = (() => {
			try {
				readPositionals(["inventory", "space.test", stray, "another-stray"]);
			} catch (error) {
				return error as Error;
			}
		})();

		expect(thrown).toBeInstanceOf(UsageError);
		expect(thrown?.message).toContain("2 unexpected arguments");
		expect(thrown?.message).not.toContain(stray);
		expect(thrown?.message).not.toContain("another-stray");
	});

	it("does not repeat an unknown command", () => {
		const typed = "hunter2-as-command";

		expect(() => readPositionals([typed, "space.test"])).toThrow(UsageError);
		expect(() => readPositionals([typed, "space.test"])).not.toThrow(new RegExp(typed));
	});

	it("needs a space", () => {
		expect(() => readPositionals(["takeover"])).toThrow(/needs a <space>/);
	});
});
