import { describe, expect, it, vi } from "vitest";
import { UsageError } from "./commands.js";
import { rejectSecretFlags, resolveSecrets, type SecretPrompt } from "./secrets.js";

const noPrompt: SecretPrompt = async () => {
	throw new Error("should not ask");
};

describe("rejectSecretFlags", () => {
	it.each([
		["--password"],
		["--password=hunter2"],
		["--space-password"],
		["--space-password=hunter2"],
		["--owner-password"],
		["--identifier"],
		["--space-identifier=x"],
		["--owner-identifier"],
	])("treats %s as a usage error that names the environment variable", (flag) => {
		expect(() => rejectSecretFlags(["takeover", "did:plc:x", flag])).toThrow(UsageError);
		expect(() => rejectSecretFlags([flag])).toThrow(/REHOME_/);
	});

	it("does not echo the value that followed the flag", () => {
		try {
			rejectSecretFlags(["--password=hunter2-secret"]);
		} catch (error) {
			expect((error as Error).message).not.toContain("hunter2-secret");
		}
	});

	it("lets ordinary flags and positionals through", () => {
		expect(() =>
			rejectSecretFlags([
				"takeover",
				"space.test",
				"--to",
				"did:web:b.test",
				"--apply",
				"--password-changed",
			]),
		).not.toThrow();
	});
});

describe("resolveSecrets", () => {
	it("prefers environment values and does not ask for them", async () => {
		const secrets = await resolveSecrets(["spaceIdentifier", "spacePassword"], {
			env: { REHOME_SPACE_IDENTIFIER: "env-id", REHOME_SPACE_PASSWORD: "env-pw" },
			interactive: true,
			ask: noPrompt,
		});

		expect(secrets).toEqual({ spaceIdentifier: "env-id", spacePassword: "env-pw" });
	});

	it("asks for what is unset, hiding passwords, and the environment still wins for the rest", async () => {
		const ask = vi.fn<SecretPrompt>(async (request) => `asked-${request.key}`);

		const secrets = await resolveSecrets(["spaceIdentifier", "spacePassword", "ownerPassword"], {
			env: { REHOME_SPACE_IDENTIFIER: "env-id" },
			interactive: true,
			ask,
			defaults: { spaceIdentifier: "space.test" },
		});

		expect(secrets).toEqual({
			spaceIdentifier: "env-id",
			spacePassword: "asked-spacePassword",
			ownerPassword: "asked-ownerPassword",
		});

		expect(ask).toHaveBeenCalledTimes(2);
		expect(ask.mock.calls[0]?.[0]).toMatchObject({ key: "spacePassword", hidden: true });
		expect(ask.mock.calls[1]?.[0]).toMatchObject({ key: "ownerPassword", hidden: true });
	});

	it("offers a default for an identifier it has to ask for", async () => {
		const ask = vi.fn<SecretPrompt>(async (request) => request.initial ?? "");

		const secrets = await resolveSecrets(["spaceIdentifier"], {
			env: {},
			interactive: true,
			ask,
			defaults: { spaceIdentifier: "space.test" },
		});

		expect(secrets.spaceIdentifier).toBe("space.test");
		expect(ask.mock.calls[0]?.[0]).toMatchObject({ hidden: false, initial: "space.test" });
	});

	it("treats an empty environment value as unset", async () => {
		const ask = vi.fn<SecretPrompt>(async () => "typed");

		const secrets = await resolveSecrets(["spacePassword"], {
			env: { REHOME_SPACE_PASSWORD: "" },
			interactive: true,
			ask,
		});

		expect(secrets.spacePassword).toBe("typed");
	});

	it("is a usage error naming the variable when nothing can be asked", async () => {
		await expect(
			resolveSecrets(["ownerPassword"], { env: {}, interactive: false, ask: noPrompt }),
		).rejects.toThrow(/REHOME_OWNER_PASSWORD/);
	});

	it("is a usage error when the answer is empty", async () => {
		await expect(
			resolveSecrets(["spacePassword"], { env: {}, interactive: true, ask: async () => "" }),
		).rejects.toBeInstanceOf(UsageError);
	});
});
