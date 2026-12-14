# Tether

Use Gemini Web to search, edit and test code on your computer. You choose which
folders to share. Only the active project can be writable.

## Install or repair on Windows

Install Node.js 20+ and Git. Close Tether sessions. In PowerShell, run

```powershell
$url = 'https://github.com/Asterobel/tether/releases/latest/download/tether.tgz'
npm.cmd install -g --allow-remote=root "--allow-scripts=$url" $url
if ($LASTEXITCODE -ne 0) { throw 'Installation failed' }
tether.cmd --version
```

**On 0.19.0, decline the in-app update.** Use the command above instead.
It also repairs 0.19.1 after “Installation directory is missing”. For checksum verification, custom prefixes, macOS or
Linux, see [installation and recovery](docs/reference.md#installation-updates-and-development).

## Connect Gemini

1. Run `tether.cmd` on Windows or `tether` elsewhere. Highlight a folder and
   press Enter to select it. Press Tab then Enter to review sharing.
2. Choose a tunnel. Review the active project and approvals, then select
   **Finish Setup**. The terminal must stay open.
3. In Gemini Web, open **Settings → Connected Apps** and add a custom app.
   Paste the MCP URL from **Connect**. Use the one-time code only in the
   sign-in prompt. [Google’s setup guide](https://support.google.com/gemini/answer/17209137)
4. Ask Gemini “Which projects can you see? Summarize the active project’s README.”

## Stay in control

Press **/** for Settings or **U** for Projects. Run `tether list` to check
what you shared and `tether use my-game` to switch. Use `tether --read-only`
to start a review session. Default approvals allow file edits without a local
prompt. Back up work and review changes with `git diff`.

What Gemini reads goes to Google with your chat, and Google may have people
review it or use it to improve its models. Don't share confidential folders.

Run `tether doctor` for installation problems or `tether revoke` to sign out
connected apps. See the [command and security reference](docs/reference.md)
and [GitHub Releases](https://github.com/Asterobel/tether/releases/latest).
