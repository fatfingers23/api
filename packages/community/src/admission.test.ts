import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import { channelSpace, communitySpaces, SELF, SPACE_TYPES } from "@colibri-social/lexicons";
import {
	applyChange,
	type ProjectionDeps,
	type RecordRef,
	type SpaceChange,
} from "@colibri-social/projections";
import { tidAt } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { admitCommunityWrites } from "./admission.js";
import { defaultRoleRecord, recordOfferedDefaults } from "./heal.js";

const COMMUNITY = "did:plc:communityxxxxxxxxxxxxxxxxxxx";
const MEMBER = "did:plc:memberxxxxxxxxxxxxxxxxxxxxx";
const OUTSIDER = "did:plc:outsiderxxxxxxxxxxxxxxxxxxx";
const SPACES = communitySpaces(COMMUNITY);
const CHANNEL = channelSpace(COMMUNITY, SPACE_TYPES.channelText, "3lkchannel001");
const NOW = "2026-09-24T00:00:00.000Z";
const PICTURE_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiibsojllbf5xhqzy6a";

let database: TestDatabase;
let deps: ProjectionDeps;
let skipped: Array<{ ref: RecordRef; reason: string }>;

const put = (
	space: string,
	author: string,
	collection: string,
	rkey: string,
	value: Record<string, unknown>,
): SpaceChange => {
	return {
		space,
		author,
		puts: [{ collection, rkey, cid: "bafytest", value: { $type: collection, ...value } }],
		deletes: [],
	};
};

const synced = async (change: SpaceChange) => {
	for (const entry of change.puts) {
		await database.db.insert(database.tables.records).values({
			space: change.space,
			author: change.author,
			collection: entry.collection,
			rkey: entry.rkey,
			cid: entry.cid,
			value: entry.value,
			indexedAt: NOW,
		});
	}

	await applyChange(deps, change);
};

const registerSpace = (uri: string, spaceType: string, skey: string) => {
	return database.db.insert(database.tables.spaces).values({
		uri,
		authority: COMMUNITY,
		spaceType,
		skey,
		community: COMMUNITY,
		host: "https://pds.test",
		createdAt: NOW,
	});
};

const channelRecord = (value: Record<string, unknown> = {}) => {
	return put(CHANNEL, COMMUNITY, "social.colibri.beta.channel", SELF, {
		name: "general",
		...value,
	});
};

const memberRecord = (did: string, roles: string[] = []) => {
	return put(SPACES.members, COMMUNITY, "social.colibri.beta.member", did, {
		subject: did,
		joinedAt: NOW,
		roles,
	});
};

const moderationRecord = (rkey: string, action: "ban" | "unban", subject: string) => {
	return put(SPACES.moderation, COMMUNITY, "social.colibri.beta.moderation", rkey, {
		action,
		subject,
		createdBy: COMMUNITY,
		createdAt: NOW,
	});
};

const message = (author: string, rkey: string, text = "hello") => {
	return put(CHANNEL, author, "social.colibri.beta.message", rkey, { text, createdAt: NOW });
};

const picture = {
	name: "shot.png",
	blob: { $type: "blob", ref: { $link: PICTURE_CID }, mimeType: "image/png", size: 1234 },
};

const messageWithPicture = (author: string, rkey: string) => {
	return put(CHANNEL, author, "social.colibri.beta.message", rkey, {
		text: "look",
		createdAt: NOW,
		attachments: [picture],
	});
};

const forwardedPicture = (author: string, rkey: string) => {
	return put(CHANNEL, author, "social.colibri.beta.message", rkey, {
		text: "",
		createdAt: NOW,
		forward: {
			source: { uri: `at://${COMMUNITY}/space/other/${MEMBER}/3mry5ybrkzc22` },
			createdAt: NOW,
			text: "",
			attachments: [picture],
		},
	});
};

const noAttachments = () => {
	return channelRecord({
		permissionOverrides: [{ member: MEMBER, allow: [], deny: ["message.attach"] }],
	});
};

const readOnly = () => {
	return channelRecord({
		permissionOverrides: [{ member: MEMBER, allow: [], deny: ["message.send"] }],
	});
};

const reaction = (author: string, rkey: string) => {
	return put(CHANNEL, author, "social.colibri.beta.reaction", rkey, {
		emoji: "👍",
		target: { did: MEMBER, rkey: "3mry5ybrkzc22" },
	});
};

const messageAuthors = async () => {
	return (await database.db.select().from(database.tables.messages)).map((row) => row.author);
};

const refusedRkeys = async () => {
	return (await database.db.select().from(database.tables.refusedWrites)).map((row) => row.rkey);
};

beforeEach(async () => {
	database = await openTestDatabase();
	skipped = [];

	deps = {
		db: database.db,
		tables: database.tables,
		now: () => NOW,
		admit: admitCommunityWrites(database.tables),
		onSkipped: (ref, reason) => skipped.push({ ref, reason }),
	};

	await registerSpace(CHANNEL, SPACE_TYPES.channelText, "3lkchannel001");
});

afterEach(async () => {
	await database.destroy();
});

describe("admitCommunityWrites", () => {
	it("admits a message from a member who may post", async () => {
		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([MEMBER]);
		expect(skipped).toEqual([]);
	});

	it("refuses a message from someone who is not a member", async () => {
		await synced(channelRecord());
		await synced(message(OUTSIDER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([]);
		expect(skipped.map((entry) => entry.ref.author)).toEqual([OUTSIDER]);
	});

	it("refuses a message from a banned member", async () => {
		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(moderationRecord("3lkmod001", "ban", MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([]);
	});

	it("refuses a reaction from someone who is not a member", async () => {
		await synced(channelRecord());
		await synced(reaction(OUTSIDER, "3lkreact001"));

		expect(await database.db.select().from(database.tables.reactions)).toEqual([]);
	});

	it("admits a react-only member's reaction and refuses their message in the same change", async () => {
		await synced(
			channelRecord({
				permissionOverrides: [{ member: MEMBER, allow: [], deny: ["message.send"] }],
			}),
		);

		await synced(memberRecord(MEMBER));

		const change = message(MEMBER, "3mry5ybrkzc22");

		change.puts.push(...reaction(MEMBER, "3lkreact001").puts);
		await synced(change);

		expect(await messageAuthors()).toEqual([]);
		expect(await database.db.select().from(database.tables.reactions)).toHaveLength(1);
	});

	it("refuses a send-only member's reaction and admits their message", async () => {
		await synced(
			channelRecord({
				permissionOverrides: [{ member: MEMBER, allow: [], deny: ["message.react"] }],
			}),
		);

		await synced(memberRecord(MEMBER));
		await synced(reaction(MEMBER, "3lkreact001"));
		await synced(message(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([MEMBER]);
		expect(await database.db.select().from(database.tables.reactions)).toEqual([]);
	});

	it("admits a reaction and refuses a message in a voice chat that denies message.send", async () => {
		const voice = channelSpace(COMMUNITY, SPACE_TYPES.channelVoice, "3lkvoice001");

		await registerSpace(voice, SPACE_TYPES.channelVoice, "3lkvoice001");

		await synced(
			put(voice, COMMUNITY, "social.colibri.beta.channel", SELF, {
				name: "lounge",
				permissionOverrides: [{ member: MEMBER, allow: ["voice.chat"], deny: ["message.send"] }],
			}),
		);

		await synced(memberRecord(MEMBER));

		const change = put(voice, MEMBER, "social.colibri.beta.message", "3mry5ybrkzc22", {
			text: "hello",
			createdAt: NOW,
		});

		change.puts.push(
			...put(voice, MEMBER, "social.colibri.beta.reaction", "3lkreact001", {
				emoji: "👍",
				target: { did: MEMBER, rkey: "3mry5ybrkzc22" },
			}).puts,
		);

		await synced(change);

		expect(await messageAuthors()).toEqual([]);
		expect(await database.db.select().from(database.tables.reactions)).toHaveLength(1);
	});

	it("refuses a message from a member outside a channel's allowed roles", async () => {
		await synced(channelRecord({ allowedRoles: ["3lkrole001"] }));
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([]);
	});

	it("admits the community's own message before the channel record arrives", async () => {
		await synced(message(COMMUNITY, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([COMMUNITY]);
	});

	it("projects a refused message once its author's member record arrives", async () => {
		await synced(channelRecord());
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		expect(await messageAuthors()).toEqual([]);

		await synced(memberRecord(MEMBER));

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("projects a refused message once its author's member record and roles arrive in one change", async () => {
		await recordOfferedDefaults(deps, COMMUNITY);
		await synced(channelRecord());
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		expect(await messageAuthors()).toEqual([]);

		// A whole repo arrives sorted by key, so a member record comes before the roles it names.
		await synced({
			space: SPACES.members,
			author: COMMUNITY,
			puts: [
				...memberRecord(MEMBER, ["3lkmembers"]).puts,
				...put(
					SPACES.members,
					COMMUNITY,
					"social.colibri.beta.role",
					"3lkmembers",
					defaultRoleRecord(0),
				).puts,
			],
			deletes: [],
		});

		expect(await messageAuthors()).toEqual([MEMBER]);
		expect(await refusedRkeys()).toEqual([]);
	});

	it("checks a refused future message against the current time on every replay", async () => {
		const future = "2026-09-25T00:00:00.000Z";
		const rkey = tidAt(future, "future");

		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, rkey));
		expect(await messageAuthors()).toEqual([]);

		await applyChange(deps, memberRecord(MEMBER));
		expect(await messageAuthors()).toEqual([]);

		expect(skipped.map((entry) => entry.reason)).toEqual([
			"message record key is dated in the future",
			"message record key is dated in the future",
		]);

		deps = { ...deps, now: () => future };
		await applyChange(deps, memberRecord(MEMBER));

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("projects a refused message once its channel record arrives", async () => {
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		expect(await messageAuthors()).toEqual([]);

		await synced(channelRecord());

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("projects a refused message once its author is unbanned", async () => {
		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(moderationRecord("3lkmod001", "ban", MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		expect(await messageAuthors()).toEqual([]);

		await synced(moderationRecord("3lkmod002", "unban", MEMBER));

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("admits a member's message with an attachment", async () => {
		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(messageWithPicture(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("refuses an attachment where message.attach is denied and admits plain text in the same change", async () => {
		await synced(noAttachments());
		await synced(memberRecord(MEMBER));

		const change = messageWithPicture(MEMBER, "3mry5ybrkzc22");

		change.puts.push(...message(MEMBER, "3mry5ybrkzc33").puts);
		await synced(change);

		expect(await messageAuthors()).toEqual([MEMBER]);

		expect(skipped.map((entry) => entry.reason)).toEqual([
			"the requester may not attach files in this channel",
		]);
	});

	it("counts forwarded attachments as attachments", async () => {
		await synced(noAttachments());
		await synced(memberRecord(MEMBER));
		await synced(forwardedPicture(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([]);
	});

	it("keeps a refused attachment out after the channel allows it again", async () => {
		await synced(noAttachments());
		await synced(memberRecord(MEMBER));
		await synced(messageWithPicture(MEMBER, "3mry5ybrkzc22"));
		expect(await messageAuthors()).toEqual([]);

		await applyChange(deps, channelRecord());

		expect(await messageAuthors()).toEqual([]);
	});

	it("keeps a backdated message from a read-only channel out after it opens again", async () => {
		await synced(readOnly());
		await synced(memberRecord(MEMBER));

		await synced(
			put(CHANNEL, MEMBER, "social.colibri.beta.message", "3mry5ybrkzc22", {
				text: "sneaky",
				createdAt: "2026-01-01T00:00:00.000Z",
			}),
		);

		await applyChange(deps, channelRecord());
		await applyChange(deps, memberRecord(MEMBER));

		expect(await messageAuthors()).toEqual([]);
		expect(await refusedRkeys()).toEqual(["3mry5ybrkzc22"]);
	});

	it("keeps an edit of a refused message out after the channel opens again", async () => {
		await synced(readOnly());
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		await applyChange(deps, channelRecord());

		const edit = message(MEMBER, "3mry5ybrkzc22", "edited");

		for (const entry of edit.puts) entry.cid = "bafyedit";

		await applyChange(deps, edit);

		expect(await messageAuthors()).toEqual([]);
	});

	it("keeps an admitted message when its edit is refused in a read-only channel", async () => {
		await synced(channelRecord());
		await synced(memberRecord(MEMBER));
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		await applyChange(deps, readOnly());
		await applyChange(deps, message(MEMBER, "3mry5ybrkzc22", "edited"));

		const rows = await database.db.select().from(database.tables.messages);

		expect(rows.map((row) => row.text)).toEqual(["hello"]);
		expect(await refusedRkeys()).toEqual([]);
	});

	it("admits a read-only refusal for a record the caller admitted before", async () => {
		await synced(readOnly());
		await synced(memberRecord(MEMBER));

		deps = { ...deps, admittedBefore: () => true };
		await synced(message(MEMBER, "3mry5ybrkzc22"));

		expect(await messageAuthors()).toEqual([MEMBER]);
	});

	it("remembers no refusal that a later member, ban or channel record can lift", async () => {
		await synced(message(MEMBER, "3mry5ybrkzc22"));
		await synced(channelRecord());
		await synced(message(OUTSIDER, "3mry5ybrkzc33"));
		await synced(memberRecord(OUTSIDER));
		await synced(moderationRecord("3lkmod001", "ban", OUTSIDER));
		await synced(message(OUTSIDER, "3mry5ybrkzc44"));

		expect(await refusedRkeys()).toEqual([]);
	});

	it("leaves an outsider's message refused when someone else joins", async () => {
		await synced(channelRecord());
		await synced(message(OUTSIDER, "3mry5ybrkzc22"));
		await synced(memberRecord(MEMBER));

		expect(await messageAuthors()).toEqual([]);
	});
});
