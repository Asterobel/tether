# neon-bridge

Lets Gemini (the web app) work on projects on your own PC. It can read and edit files, search, use git and run your
builds and tests. You pick which folders it sees, and nothing on your PC gets opened up to the internet.

It's plain Node.js with no dependencies, and it works with any project.

## Install

You need Node.js 20+ and Git. On Windows:

```
winget install OpenJS.NodeJS.LTS Git.Git
```

(macOS: `brew install node git`.) Open a new terminal, then:

```
npm install -g github:Asterobel/neon-bridge
```

You need to be in the Asterobel org on GitHub for that to work. Run the same command again to update.

## Set up

```
neon-bridge
```

The first time, it walks you through setup with arrow-key menus:

1. Pick a project folder to share, or a folder that holds all your projects.
2. Pick how Gemini reaches your PC. If you have a domain on Cloudflare, use that: you get a permanent link like
   `gemini.yourdomain.com` and setup does all the Cloudflare work for you. Otherwise Tailscale is the next best.
   The quick tunnel needs no account but the link changes every time you start.
3. Pick whether it asks you before builds, commits and pushes, or just does them.

You can rerun it any time with `neon-bridge setup`.

## Connect Gemini

When it's running it prints a link and an approval code. In Gemini go to Settings → Connected Apps → Add a custom
app, paste the link, and type the code when the sign-in page asks for it.

Then just mention the app in a chat and tell it what to do. Gemini will ask the first time it uses each tool that
changes something; hit "Always allow" if you don't want to be asked again.

Ctrl+C stops it.

Custom apps in Gemini currently need a personal Google account, 18+, in the US, with Gemini Apps Activity on.
That's Google's rule, not ours.

## Everyday commands

```
neon-bridge add D:\code\my-game       share another folder (works while it's running)
neon-bridge add-workspace D:\code     share every folder inside D:\code, including new ones
neon-bridge remove my-game            stop sharing a project
neon-bridge list                      see what's shared
neon-bridge mode auto                 stop asking before builds/commits/pushes (or: mode ask)
neon-bridge revoke                    sign Gemini out everywhere
```

Gemini edits your real files, not copies, so keep your projects in git. `git diff` shows what it changed and
`git restore` undoes it.

## What it won't do

It can't run arbitrary commands, browse the web, force-push, delete branches, or touch anything outside the folders
you shared. Secrets like `.env` files, SSH keys and cloud credentials are blocked by default, and it can't change its
own settings. Builds only run the project's own scripts (npm, Maven, Gradle, Cargo, Go, .NET, pytest, Make and so
on), and in ask mode you approve each one in the terminal first.

## If it gets stuck

The bridge window prints a line for everything Gemini does. If Gemini says "Connecting…" and no new line shows up,
the problem is on Gemini's end. Starting a new chat usually fixes it, since long chats with big files tend to stall.
A yellow "failed" line means the bridge returned an error and tells you why.

More detail is in `~/.neon-bridge/requests.log` and `~/.neon-bridge/audit.log`.

## More

Settings, every command, and how the security works: [docs/reference.md](docs/reference.md).

Each person should run their own copy with their own Google account. Don't share your link or code.

Inspired by [easy-mcp](https://github.com/mrkaylabs/easy-mcp). MIT licensed.
