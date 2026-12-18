#!/usr/bin/env node
import { parseArgs } from "node:util";
import * as clack from "@clack/prompts";
import {
	inventory,
	PASSWORD_CHANGE_STEPS,
	RefusedError,
	readPositionals,
	takeover,
	UsageError,
	verify,
} from "./commands.js";
import { DEFAULT_PLC_URL, realDeps } from "./deps.js";
import { rejectSecretFlags, resolveSecrets, type SecretPrompt } from "./secrets.js";

const USAGE = `colibri-rehome, move a Space whose AppView is gone to another AppView

  colibri-rehome inventory <space>
  colibri-rehome takeover <space> --to <appview-did> [--apply] [--password-changed]
                 [--accept-category-override-risk] [--allow-insecure-appview]
  colibri-rehome verify <space> --expect <appview-did>

<space> is the Space account's handle or DID. Common option: --plc-url <url> (default https://plc.directory).

inventory   Read only. Lists the Space's spaces with their policies, the community and community.host
            records, and the categories, saying which carry permission overrides.
takeover    Without --apply, prints what would change and where the Space account's login would be sent.
            With --apply, asks <appview-did> to take the Space over.
            --apply needs --password-changed: the Space account's password must have been changed first
            (by the PDS's emailed reset), its app passwords revoked, and, if the old AppView may still be
            running, two hours must have passed. In a terminal, --apply asks you instead of refusing.
            --apply refuses while a category carries permission overrides, which the new AppView can
            judge differently for past messages, unless --accept-category-override-risk is given.
            --apply sends the login only to an https endpoint, or plain http on localhost, 127.0.0.1 or
            [::1], unless --allow-insecure-appview is given.
verify      Exits 1 if any managed policy or either record names another AppView, or if the new AppView
            does not answer getCommunity for the Space.

Logins come from the environment, or are asked for: identifiers (handles or DIDs) with a visible prompt,
passwords hidden. They are never accepted as flags.
  REHOME_SPACE_IDENTIFIER   the Space account's handle or DID
  REHOME_SPACE_PASSWORD     the Space account's FULL password. An app password does not work for Space calls
  REHOME_OWNER_IDENTIFIER   your own handle or DID (takeover --apply)
  REHOME_OWNER_PASSWORD     your own password, or an app password (takeover --apply)

Exit codes: 0 done (for takeover, also moved and still indexing), 1 refused, outcome unknown or verify
found problems, 2 usage error.`;

const ask: SecretPrompt = async ({ label, hidden, initial }) => {
	const answer = hidden
		? await clack.password({ message: label })
		: await clack.text({
				message: label,
				...(initial === undefined ? {} : { initialValue: initial, defaultValue: initial }),
			});

	if (clack.isCancel(answer)) throw new RefusedError("Cancelled.");

	return String(answer ?? "");
};

const parse = (argv: string[]) => {
	rejectSecretFlags(argv);

	try {
		return parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				to: { type: "string" },
				expect: { type: "string" },
				apply: { type: "boolean", default: false },
				"password-changed": { type: "boolean", default: false },
				"accept-category-override-risk": { type: "boolean", default: false },
				"allow-insecure-appview": { type: "boolean", default: false },
				"plc-url": { type: "string", default: DEFAULT_PLC_URL },
				help: { type: "boolean", short: "h", default: false },
			},
		});
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
};

const confirmPasswordChanged = async (): Promise<boolean> => {
	clack.note(PASSWORD_CHANGE_STEPS, "Before taking over");

	const answer = await clack.confirm({
		message:
			"Have you changed the Space account's password, revoked its app passwords, and, if the old AppView may still be running, waited two hours?",
		initialValue: false,
	});

	return answer === true;
};

const run = async (argv: string[]): Promise<number> => {
	const { values, positionals } = parse(argv);

	if (values.help || positionals.length === 0) {
		process.stdout.write(`${USAGE}\n`);

		return values.help ? 0 : 2;
	}

	const { command, space } = readPositionals(positionals);

	const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

	const deps = realDeps({
		plcUrl: values["plc-url"] as string,
		fetch: globalThis.fetch,
		out: (line) => {
			process.stdout.write(`${line}\n`);
		},
	});

	const secretOptions = {
		env: process.env,
		interactive,
		ask,
		defaults: { spaceIdentifier: space },
	};

	switch (command) {
		case "inventory": {
			const secrets = await resolveSecrets(["spaceIdentifier", "spacePassword"], secretOptions);

			await inventory(deps, {
				space,
				identifier: secrets.spaceIdentifier,
				password: secrets.spacePassword,
			});

			return 0;
		}
		case "takeover": {
			if (!values.to) throw new UsageError("takeover needs --to <appview-did>");

			let passwordChanged = values["password-changed"];

			if (values.apply && !passwordChanged && !interactive) {
				throw new RefusedError(PASSWORD_CHANGE_STEPS);
			}

			if (values.apply && !passwordChanged && interactive) {
				passwordChanged = await confirmPasswordChanged();

				if (!passwordChanged) {
					throw new RefusedError(
						"Not applied. Change the Space account's password first, then run this again.",
					);
				}
			}

			const spaceSecrets = await resolveSecrets(
				["spaceIdentifier", "spacePassword"],
				secretOptions,
			);

			const ownerSecrets = values.apply
				? await resolveSecrets(["ownerIdentifier", "ownerPassword"], secretOptions)
				: { ownerIdentifier: "", ownerPassword: "" };

			await takeover(deps, {
				space,
				to: values.to,
				apply: values.apply,
				passwordChanged,
				allowInsecureAppview: values["allow-insecure-appview"],
				acceptCategoryOverrideRisk: values["accept-category-override-risk"],
				spaceLogin: {
					identifier: spaceSecrets.spaceIdentifier,
					password: spaceSecrets.spacePassword,
				},
				ownerLogin: {
					identifier: ownerSecrets.ownerIdentifier,
					password: ownerSecrets.ownerPassword,
				},
			});

			return 0;
		}
		case "verify": {
			if (!values.expect) throw new UsageError("verify needs --expect <appview-did>");

			const secrets = await resolveSecrets(["spaceIdentifier", "spacePassword"], secretOptions);

			const problems = await verify(deps, {
				space,
				expect: values.expect,
				spaceLogin: { identifier: secrets.spaceIdentifier, password: secrets.spacePassword },
			});

			return problems.length === 0 ? 0 : 1;
		}
		default:
			throw new UsageError("unknown command");
	}
};

const main = async (): Promise<void> => {
	let code: number;

	try {
		code = await run(process.argv.slice(2));
	} catch (error) {
		if (error instanceof UsageError) {
			process.stderr.write(`${error.message}\nRun colibri-rehome --help for usage.\n`);
			code = 2;
		} else {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			code = 1;
		}
	}

	process.exit(code);
};

await main();
