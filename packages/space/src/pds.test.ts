import { describe, expect, it } from "vitest";
import { XrpcError } from "./errors.js";
import { PdsClient } from "./pds.js";
import type { HostSession } from "./session.js";
import type { SpaceRefString } from "./space-ref.js";

const REPO = "did:plc:t4ckug4y36pkmxo5ej75v3ug";
const AUTHORITY = "did:plc:rjwk3hgp6bidml6zlwvyhdwi";

const SPACE =
	`at:space/${AUTHORITY}/social.colibri.beta.channel.text/3mttl45nkb22p` as SpaceRefString;

const COLLECTION = "social.colibri.beta.message";
const CID = "bafkreif62j6x5eug3jub6ympnpsoqzzz5wrqnvxzrna4c4watqfkdxms4e";

const session: HostSession = {
	did: REPO,
	handle: "alice.test",
	run: (call) => call({ kind: "bearer", token: "access-token" }),
};

const json = (body: unknown, status = 200) => {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
};

const clientWith = (respond: (request: Request) => Response) => {
	const requests: Request[] = [];

	const client = new PdsClient({
		service: "https://pds.test",
		fetch: async (input, init) => {
			const request = new Request(input, init);

			requests.push(request);

			return respond(request);
		},
	});

	return { client, requests };
};

describe("PdsClient.getRecord", () => {
	it("sends space, repo, collection and rkey with the session's auth", async () => {
		const { client, requests } = clientWith(() =>
			json({ uri: "at://x", cid: CID, value: { text: "hi" } }),
		);

		const record = await client.getRecord<{ text: string }>(session, {
			space: SPACE,
			repo: REPO,
			collection: COLLECTION,
			rkey: "3lkmsg1",
		});

		expect(record).toEqual({ cid: CID, value: { text: "hi" } });

		const url = new URL(requests[0]?.url ?? "");

		expect(url.pathname).toBe("/xrpc/com.atproto.space.getRecord");

		expect(Object.fromEntries(url.searchParams)).toEqual({
			space: SPACE,
			repo: REPO,
			collection: COLLECTION,
			rkey: "3lkmsg1",
		});

		expect(requests[0]?.headers.get("authorization")).toBe("Bearer access-token");
	});

	it("returns null when the PDS answers RecordNotFound", async () => {
		const { client } = clientWith(() => json({ error: "RecordNotFound", message: "nope" }, 400));

		await expect(
			client.getRecord(session, { space: SPACE, repo: REPO, collection: COLLECTION, rkey: "x" }),
		).resolves.toBeNull();
	});

	it("still throws other failures", async () => {
		const { client } = clientWith(() => json({ error: "SpaceNotFound", message: "no" }, 400));

		await expect(
			client.getRecord(session, { space: SPACE, repo: REPO, collection: COLLECTION, rkey: "x" }),
		).rejects.toBeInstanceOf(XrpcError);
	});
});

describe("PdsClient.listRecords", () => {
	it("passes cursor and limit through and returns the records and cursor", async () => {
		const records = [{ collection: COLLECTION, rkey: "a", cid: CID, value: { text: "a" } }];
		const { client, requests } = clientWith(() => json({ records, cursor: "next" }));

		const page = await client.listRecords(session, {
			space: SPACE,
			repo: REPO,
			collection: COLLECTION,
			limit: 10,
			cursor: "abc",
		});

		expect(page).toEqual({ records, cursor: "next" });

		const url = new URL(requests[0]?.url ?? "");

		expect(url.pathname).toBe("/xrpc/com.atproto.space.listRecords");

		expect(Object.fromEntries(url.searchParams)).toEqual({
			space: SPACE,
			repo: REPO,
			collection: COLLECTION,
			limit: "10",
			cursor: "abc",
		});
	});
});

describe("PdsClient.listSpaces and allSpaces", () => {
	it("passes limit and cursor through", async () => {
		const { client, requests } = clientWith(() => json({ spaces: [] }));

		await client.listSpaces(session, {
			spaceDid: AUTHORITY,
			spaceType: "social.colibri.beta.channel.text",
			limit: 5,
			cursor: "c1",
		});

		const url = new URL(requests[0]?.url ?? "");

		expect(url.searchParams.get("limit")).toBe("5");
		expect(url.searchParams.get("cursor")).toBe("c1");
	});

	it("follows the cursor across pages in order and stops when none comes back", async () => {
		const { client, requests } = clientWith((request) => {
			const cursor = new URL(request.url).searchParams.get("cursor");

			return cursor === null
				? json({ spaces: [{ space: "s1" }, { space: "s2" }], cursor: "p2" })
				: json({ spaces: [{ space: "s3" }] });
		});

		const spaces = await client.allSpaces(session, {
			spaceDid: AUTHORITY,
			spaceType: "social.colibri.beta.channel.text",
		});

		expect(spaces).toEqual(["s1", "s2", "s3"]);
		expect(requests).toHaveLength(2);
	});
});
