<div align="center">

![aca — Aliyun Cloud Assistant CLI](.github/banner.svg)

[![npm](https://img.shields.io/npm/v/@ninesols/aca-cli?logo=npm)](https://www.npmjs.com/package/@ninesols/aca-cli)
[![node](https://img.shields.io/node/v/@ninesols/aca-cli?logo=nodedotjs)](https://nodejs.org/)
[![license](https://img.shields.io/npm/l/@ninesols/aca-cli)](LICENSE)

[简体中文](README.md) | English

</div>

Deploy IIS sites and Windows services to Windows ECS instances and [Cloud Assistant managed instances](#cloud-assistant-managed-instances), roll them back, run PowerShell, and check or replace SSL certificates.

> **[Use Remote Desktop through Alibaba Cloud even without a cloud server](#remote-desktop)**
>
> Once your development machine at home is registered with Cloud Assistant and has Remote Desktop enabled, give it the alias `home`. When you're away, run `aca rdp home` to pick up the conversation with your AI coding agent, review the changes and run tests. You don't need a public IP or a relay server of your own, and you don't have to expose port 3389 to the internet.

- **Nothing else to install and no ports to open on ECS**: aca uses the preinstalled [Cloud Assistant](https://www.alibabacloud.com/help/en/ecs/user-guide/overview-10) client.
- **One command deploys every server**: aca goes one server at a time: it stops the site or service, backs up, copies over, starts and checks it, and stops at the first failure; with a load balancer (CLB, ALB or NLB), it takes the server out first and puts it back after.
- **A pre-check before every deploy**: aca catches a stale build, assembly references that would fail only when the code runs, or a .NET Framework version the server lacks, before stopping any site.
- **.NET Framework projects keep the server's own `web.config`**: aca leaves connection strings and other per-server values alone and merges in only what the build decides, such as binding redirects.
- **You can roll back a bad deploy**: aca backs up the files every deploy overwrites, and one `aca rollback` can undo several deploys.
- **Troubleshoot without logging on to the servers**: use `aca logs` and `aca events` to fetch a site's IIS log and related Windows events from every server at once, and `aca diff` to find which server's files differ.
- **Check and replace SSL certificates**: use `aca certs` to see the certificate each server actually serves in a handshake and the days it has left, and `aca certs replace` to switch certificates in bulk; aca does a handshake on the server itself afterwards and switches back to the old certificate if anything is wrong.
- **Comes with an Agent Skill**: tell Claude Code, Codex or another AI agent "deploy MyApp to the test site", and it runs `--check` first, shows you the result and deploys after you confirm; ask it to "give every server a health check", and it can use `aca run` to find out what fills the disks, whether the databases are being backed up, how long since the last patch, which ports are listening and more.

> [!CAUTION]
> Cloud Assistant runs as SYSTEM, so `aca run` can run **any** PowerShell on the servers: whoever holds this AccessKey, human or AI agent, is their administrator. The skill tells AI agents to ask you before changing a server; that is a rule for the AI agent to follow, not a permission control.

## Contents

- [Install](#install)
- [Cloud Assistant managed instances](#cloud-assistant-managed-instances)
- [Remote Desktop](#remote-desktop): [`aca rdp`](#aca-rdp)
- [Configuration](#configuration): [Applications under a site](#applications-under-a-site), [Credentials and permissions](#credentials-and-permissions)
- [Constraints](#constraints)
- [Commands](#commands)
  - [`aca run`](#aca-run), [`aca diff`](#aca-diff)
  - [`aca deploy`](#aca-deploy): [Pre-check](#pre-check), [Environment config](#environment-config), [Load balancer](#load-balancer), [After a failed deploy](#after-a-failed-deploy)
  - [`aca reboot`](#aca-reboot), [`aca certs`](#aca-certs), [`aca certs replace`](#aca-certs-replace)
- [Disclaimer](#disclaimer)

## Install

Requires Node 22.12+.

```sh
npm install -g @ninesols/aca-cli
aca skill install  # the skill for Claude Code and Codex; run it again after upgrading aca
```

Other AI agents that support the open Agent Skills standard can install it with `npx skills add YoungsunLi/aca -g`, which asks which AI agents to install it for; it installs the latest skill on GitHub, which may not match your aca version.

## Cloud Assistant managed instances

For software running on a Windows PC or server on a customer's private network, you can use aca to inventory sites and services, transfer files, deploy, troubleshoot and roll back without a public IP. The Cloud Assistant client connects out to Alibaba Cloud. You don't need to expose inbound ports or enable Remote Desktop.

- **Permissions**: only run a registration script from an Alibaba Cloud account you trust. That account can run commands as SYSTEM.
- **Data flow**: scripts and command output pass through Alibaba Cloud. Deployment packages and file transfers go through a private OSS bucket. Servers use time-limited signed URLs over HTTPS on the internet and don't need an AccessKey installed. Confirm that the customer allows this data to leave their network before registering. See [Constraints](#constraints).
- **Cost**: managed instances themselves are free. OSS charges for storage, requests and outbound internet traffic, including each server's package download even with `--check`.

1. Check the [Cloud Assistant requirements](https://www.alibabacloud.com/help/en/ecs/user-guide/manage-servers-that-are-not-provided-by-alibaba-cloud). In Cloud Assistant, choose a region and create a registration code under managed instances. Run the registration script as an administrator on the remote machine.
2. Set up [credentials](#credentials-and-permissions) locally and put the registration region in `~/.aca/config.json`, e.g. `{"region":"cn-hangzhou"}`. Run `aca instances --managed` to find the instance ID (starts with `mi-`). `online` only means the Cloud Assistant client is connected.
3. Before deploying, run `aca discover <instance-id>` to inventory that server and use the draft to fill in the [configuration](#configuration). Commands and config accept IDs or aliases for both managed instances and ECS instances (`i-`). Only on ECS can aca take servers out of a load balancer and put them back.

## Remote Desktop

aca uses [Session Manager](https://www.alibabacloud.com/help/en/ecs/user-guide/connect-to-an-instance-by-using-session-manager-2/) to forward your local RDP connection to port 3389 on the remote machine. Session Manager itself is free. You don't need to configure OSS for Remote Desktop.

1. **Enable Remote Desktop**: outside ECS, [register with Cloud Assistant](#cloud-assistant-managed-instances) first. Enable Session Manager for the Alibaba Cloud account and [Windows Remote Desktop](https://learn.microsoft.com/en-us/windows-server/remote/remote-desktop-services/remotepc/remote-desktop-allow-access) on the remote machine. Session Manager requires version 2.1.3.256 or later of the Cloud Assistant client for Windows.
2. **Set up your local machine**: [install aca](#install) and set up [credentials](#credentials-and-permissions) with the `ecs:DescribeCloudAssistantStatus` and `ecs:StartTerminalSession` RAM permissions. Put the registration region or ECS region in `~/.aca/config.json`, e.g. `{"region":"cn-hangzhou"}`.

### `aca rdp`

Run `aca rdp <instance-id>` to connect. Each session is capped at 200 kbit/s (about 25 KB/s), suitable for reviewing code, editing settings and troubleshooting, not gaming or watching videos. Use `aca push` and `aca pull` to transfer files.

To connect to your development machine using the alias `home`, put its region and instance ID in your local config:

```json
{ "region": "cn-hangzhou", "instances": { "home": "mi-xxxxxxxx" } }
```

```sh
aca rdp home
```

- **Windows**: aca opens the built-in Remote Desktop client (mstsc). Sign in with a Windows account on the remote machine and close the window to end the session. Credentials saved by mstsc are separate for each machine. aca neither stores nor passes the password.
- **macOS, Linux, or `--no-launch`**: aca only opens a tunnel and prints a local address for your RDP client. Press Ctrl+C to close the tunnel.

## Configuration

Set up [credentials](#credentials-and-permissions) and write a config at `~/.aca/config.json` or the path in `ACA_CONFIG`. To list instances, open a remote desktop or run PowerShell (without `-o`) by instance ID, the config needs only the region, e.g. `{"region":"cn-hangzhou"}`.

- Before deploying, run `aca discover` and use the draft it prints for `instances`, `sites` and `services`. By default aca checks running Windows ECS instances only. With `--managed` it checks online Windows managed instances instead. It skips services installed under Windows, Program Files or ProgramData.
- **Commands that require `oss.bucket`**: `deploy`, `run -o`, `pull`, `push`, `logs`, `events`, `diff`, `certs replace`, `rollback`, `reboot` and `lb restore`, except for `rollback --check`, `reboot --check` and `certs replace --check` with a thumbprint.

```json
{
  "region": "cn-hangzhou",
  "oss": { "bucket": "my-deploy-bucket", "prefix": "deploy/" },
  "instances": { "web1": "i-bp1xxxxxxxx", "web2": "i-bp1yyyyyyyy" },
  "sites": {
    "Default Web Site": {
      "instances": ["web1", "web2"],
      "project": "MyApp.Web",
      "publish": "D:\\Publish\\MyApp",
      "exclude": ["web.config", "bin/Res"],
      "stage": "Default Web Site TEST",
      "clb": "lb-bp1zzzzzzzz",
      "note": "production"
    },
    "Default Web Site TEST": { "instances": ["web1"], "publish": "D:\\Publish\\MyApp", "exclude": ["web.config", "bin/Res"] }
  },
  "services": {
    "MyApp.Worker": {
      "instances": ["web1", "web2"],
      "publish": "D:\\Publish\\Worker",
      "dir": "D:\\Services\\Worker",
      "exclude": ["MyApp.Worker.exe.config"]
    }
  }
}
```

The keys of `sites` are IIS site names, with an application under a site written as `site name/path` (see [Applications under a site](#applications-under-a-site)); commands that take a site or service name only accept the sites registered here and the services registered in `services` below. Every field except `instances` is optional:

| Field | Description |
| --- | --- |
| `instances` | The servers (aliases or instance IDs) hosting the site, in deploy order |
| `publish` | The publish directory on this machine, used when `deploy` is given no path |
| `exclude` | Paths in the package (directories or files) that are not deployed: list where the server keeps its own secrets and [environment config](#environment-config), and deploys won't overwrite them |
| `overwriteConfig` | When `true`, the environment config in the package is deployed whole like any other file (by default it has to be listed in `exclude`, or aca reports an error): for projects that keep no environment values in that file |
| `stage` | Names the staging site: this site only takes a package the staging site has tried out, that is, the last entry in the staging site's deploy log on every server is a successful deploy of it; `--skip-stage` skips this requirement. `--from-stage` deploys exactly that package; given a local path, aca compares the zip it would upload, so a rebuild, or a directory on one side and a zip on the other, makes a different package |
| `keep` | How many backups each server keeps, 5 by default; `rollback` can undo at most that many of the latest deploys, and an older version takes redeploying an older build |
| `clb`<br>`alb`<br>`nlb` | The load balancer server group the site's requests go through, at most one of the three: before a deploy, rollback or restart works on each server, aca takes it out of this group; see [Load balancer](#load-balancer). `clb` takes a Classic Load Balancer (CLB) instance ID (`lb-`, for its default server group) or vServer group ID (`rsp-`); `alb` and `nlb` take the ID of an Application or Network Load Balancer server group (`sgp-`) |
| `project`<br>`note` | Only shown by `aca sites` and `aca services`, to help find the right site or service |

The keys of `services` are Windows service names (the ones `sc query` lists, not the display names). The fields are the same as for a site, without `stage` and the three load balancer fields, plus a required `dir`: the installation directory on the servers. aca doesn't deploy a service while other services that depend on it are running, since stopping it would stop them too; deploy such a service by hand.

### Applications under a site

An IIS application under a site (the kind "Add Application" creates in IIS Manager) is written as `site name/path`, such as `Default Web Site/api`, and registered in `sites` with the same fields as a site. Where it differs from a site:

- **Only the application's own app pool is stopped**, and the site and its other applications keep running; when the app pool is shared with the site or other applications, the pre-check lists the ones that go down with it.
- **When the application's directory is inside the site's (or another application's or virtual directory's of the same site), aca keeps its backups, deploy log and lock file under `<outermost directory>.aca-apps\`, next to the outermost directory**, so that IIS doesn't serve them. If the site itself is deployed too, list the application's directory in the site's `exclude`, so `aca diff` of the site doesn't compare the application's files as well.

### Credentials and permissions

Credentials are resolved by the Alibaba Cloud SDK's [default credential chain](https://www.alibabacloud.com/help/en/sdk/developer-reference/v2-manage-node-js-access-credentials), shared with the Alibaba Cloud CLI: once you have run `aliyun configure` there is nothing more to set up; you can also set the environment variables `ALIBABA_CLOUD_ACCESS_KEY_ID` and `ALIBABA_CLOUD_ACCESS_KEY_SECRET`, which take precedence over `aliyun configure`.

**RAM permissions**:

| Product | Permissions |
| --- | --- |
| ECS | `ecs:RunCommand`, `ecs:DescribeInvocationResults` (running scripts), `ecs:DescribeInstances` (listing or discovering ECS instances in the region), `ecs:DescribeManagedInstances` (`aca instances --managed` and `aca discover --managed`), `ecs:DescribeCloudAssistantStatus` (`aca rdp` and the Cloud Assistant column of `aca instances`), `ecs:StartTerminalSession` (`aca rdp`) |
| OSS | `oss:PutObject`, `oss:GetObject`, `oss:ListObjects`, `oss:GetBucketPolicyStatus`, `oss:DeleteObject`; on a versioned bucket, `run -o`, `pull`, `push`, `logs`, `events`, `diff` and `certs replace` need `oss:DeleteObjectVersion` to delete the files they pass through OSS |
| CLB | For sites with `clb`: `slb:DescribeLoadBalancerListeners`, `slb:DescribeHealthStatus`; plus `slb:DescribeLoadBalancerAttribute`, `slb:SetBackendServers` for an instance ID, or `slb:DescribeVServerGroupAttribute`, `slb:SetVServerGroupAttribute`, `slb:DescribeRules` for a vServer group ID |
| ALB | For sites with `alb`: `alb:ListServerGroupServers`, `alb:UpdateServerGroupServersAttribute`, `alb:ListServerGroups`, `alb:ListListeners`, `alb:GetListenerHealthStatus` |
| NLB | For sites with `nlb`: `nlb:ListServerGroupServers`, `nlb:UpdateServerGroupServersAttribute`, `nlb:ListServerGroups`, `nlb:ListLoadBalancers`, `nlb:ListListeners`, `nlb:GetListenerHealthStatus` |
| Certificate Management Service | To take certificates from the cloud: `yundun-cert:ListUserCertificateOrder`, `yundun-cert:GetUserCertificateDetail`; the service authorizes per operation, so the resource can only be `*` |

> [!WARNING]
> Grant `ecs:RunCommand` per instance ID, never `*`: this AccessKey is an administrator of every instance it is granted on.

## Constraints

- **The bucket must be in `region`**, the ECS region or the managed instance registration region. ECS uses the internal OSS endpoint. This machine and managed instances use the public endpoint. If you can't use the default public domain, set `oss.cname` to a [custom domain bound to the bucket](https://www.alibabacloud.com/help/en/oss/user-guide/access-buckets-via-custom-domain-names), e.g. `files.example.com`. It must connect directly to OSS over HTTPS, without a CDN that could serve stale leases.
- **Servers need the [Cloud Assistant client](https://www.alibabacloud.com/help/en/ecs/user-guide/install-the-cloud-assistant-agent#775c8cd747xcj) 2.0.0.612 or later** (preinstalled on servers created from public images since December 2017, and it updates itself); earlier versions abort aca's commands.
- **On servers whose system locale is not English (United States), characters outside GBK (e.g. ä, emoji) in the output turn into question marks**; Chinese is not affected.
- **On Server 2019 and earlier, `aca events` can't list the logs a .NET application writes under the .NET Runtime source**, except the one for a crash.
- **A site or service directory must be a plain directory on a local drive**, not a drive root or a UNC path, and not nested inside another site's or service's directory ([applications under a site](#applications-under-a-site) aside): backups and the deploy log live next to it.
- **Don't manually delete the `<root>.bak-<time>` backups or `<root>.aca-*` files next to that directory**: if the records show that any server lacks a backup needed for the rollback, aca stops before rolling back any server. With incomplete records, aca can still skip a deploy and restore a mix of files that was never deployed.
- **This machine and the servers must be in the same time zone**: the pre-check compares file times in the package with the copies on the server to catch a stale build, and the zip stores local time.
- **`exclude` does not filter transfers**: even with `deploy --check`, aca uploads local packages to OSS and every target server downloads and extracts the entire package. Before packaging, move any secrets or config the customer must not receive out of the publish directory.
- **Packages stay in OSS under `oss.prefix`, named by their SHA-256**; aca doesn't delete them, so set up a lifecycle rule on the bucket to expire them. `--from-stage` takes the staging site's package from there, so allow more days than you take from deploying to the staging site to deploying production.
- **The bucket must be private, and its hotlink protection must allow an empty Referer** (the servers download packages without a Referer): packages are not encrypted, so before every deploy aca makes sure they can't be read anonymously, and stops with an error otherwise.
- **`run -o`, `pull`, `push`, `logs`, `events`, `diff` and `certs replace` pass files through OSS**: aca encrypts them with a one-time key and deletes them once read, but the key and the PFX password stay in the Cloud Assistant invocation history, where anyone who can read it sees them.
- **Only one deploy or rollback runs on a site or service at a time**: aca relies on a lease under `oss.prefix` on OSS, so when several people deploy the same sites, configure the same bucket and `oss.prefix`, or nothing stops them deploying at once.

## Commands

Every command prints plain text and exits non-zero on failure; see `aca <command> --help` for the options.

**Servers and config**

```sh
aca instances                                   # list ECS instances in the region and their Cloud Assistant client versions
aca instances --managed                         # list only Cloud Assistant managed instances in the region and their connection status
aca discover                                    # list sites and services on running Windows ECS instances, with a config draft
aca discover --managed                          # inventory online Windows managed instances only
aca discover web1 web2                          # only these servers; ECS and managed instances can be mixed
aca sites                                       # list the configured sites with their project, publish directory and servers
aca services                                    # list the configured Windows services with their directory on the servers
```

**Troubleshooting and ad-hoc operations**

```sh
aca run web1 "Get-Website | select name,state"  # run any PowerShell as SYSTEM
aca run web1 --file ./check.ps1                 # run the script in a file, for scripts with $, quotes or line breaks
aca run web1 --file ./list.ps1 -o list.txt      # save the output to a local file, free of the Cloud Assistant output limit
aca rdp web1                                    # open web1's remote desktop
aca pull web1 "C:\inetpub\logs\LogFiles\W3SVC1\u_ex260919.log"  # copy a file from a server to the current directory
aca push web1 ./rewrite_amd64.msi "C:\Windows\Temp"  # copy a local file into a directory on a server
aca logs "Default Web Site"                     # the latest 20 lines of the site's IIS log on each server, in UTC
aca logs "Default Web Site" --since 30m -n 500  # the latest 500 lines of the last 30 minutes
aca logs "Default Web Site" --httperr --since 2h  # requests to the site that never reached IIS in the last 2 hours
aca events "Default Web Site"                   # the latest 20 Windows events about the site on each server
aca events MyApp.Worker --since 2h              # the service's events of the last 2 hours
aca diff "Default Web Site"                     # compare the files on every server by content hash and list the ones that differ
aca diff "Default Web Site" bin                 # compare one directory under the site directory only
aca reboot web1 web2 --check                    # restart nothing; list the sites and services to check and the load balancers to take the servers out of
aca reboot web1 web2                            # restart web1, then web2 once web1's sites and services are back up
```

**Deploy and roll back**

```sh
aca deploy "Default Web Site" --check -m "release-2026-09"  # pre-check only: list the files to overwrite and add, the site keeps running
aca deploy "Default Web Site" -m "release-2026-09"  # deploy the directory in the publish field of the config; -m goes into the deploy log
aca deploy "Default Web Site" ./MyApp.zip -m "release-2026-09"  # deploy another directory or zip, ignoring the publish field
aca deploy "Default Web Site" --from-stage -m "release-2026-09"  # deploy the package the staging site last deployed
aca deploy MyApp.Worker -m "release-2026-09"    # deploy a Windows service, same options as a site
aca deploy "Default Web Site/api" ./api -m "release-2026-09"  # deploy an application under a site
aca status "Default Web Site"                   # state, newest file time + last 5 deploy/rollback entries of each server
aca status                                      # a line per server for every site and service: state, newest file time, last deploy/rollback
aca rollback "Default Web Site" --check         # the backups each server still has, their size, and which deploys would be undone
aca rollback "Default Web Site"                 # roll back the latest deploy
aca rollback "Default Web Site" 20260918T020100Z  # roll back that deploy and every deploy after it
aca lb "Default Web Site"                       # weight of each server in the load balancer server group
aca lb restore "Default Web Site" web1          # put web1, taken out earlier, back into the load balancer
```

**Certificates**

```sh
aca certs                                       # certificates the HTTPS bindings of running sites actually serve on each server
aca certs replace ./a.pfx --password-file ./pw.txt --check  # see which HTTPS bindings each server would switch to this certificate
aca certs replace ./a.pfx --password-file ./pw.txt  # switch them
aca certs cloud                                 # unexpired certificates in Certificate Management Service, and their IDs
aca certs replace --from-cloud 22863954         # switch to that cloud certificate, PFX built by aca
```

### `aca run`

aca runs PowerShell on the server as SYSTEM; if the script exits non-zero (an uncaught exception included), aca exits with the same code.

- **Use `--file <file>` for a script with `$`, quotes or line breaks**: a script on the command line goes through the local shell first, which may silently change them.
- **By default a failing PowerShell command only reports an error** and the exit code stays 0; start the script with `$ErrorActionPreference = 'Stop'` to make any error a failure.
- **On Server 2012 and 2012 R2 a script waiting for input (a missing mandatory parameter, `Read-Host`, a confirmation prompt) hangs until the timeout**.
- **If the script exits with 3010 or 3009, the Cloud Assistant client restarts or shuts down the server right after**: installers often return 3010 to ask for a restart, so don't pass their exit code on with `exit`; restart with `aca reboot` after installing.
- **A script can be about 18 KB of plain English text at most**: Cloud Assistant limits a command to 24 KB after base64, and aca adds code of its own; with `-o` it's 2 to 5 KB less.
- **Change the files of sites and services with `aca deploy`**: whatever you change with `aca run` or `aca push` has no backup, and `aca rollback` can't undo it.

### `aca diff`

When the servers behind a load balancer hold different files, the site works on one refresh and fails on the next. Use `aca diff` to compare the files on every server by content hash and list the ones that differ between servers.

- **It compares every file under the site directory (for a service, under `dir`), except the paths in `exclude`**; list upload and log directories in `exclude` too and they are skipped as well. For a service only `.dll`, `.exe` and the .NET Core `*.runtimeconfig.json` and `*.deps.json` are compared.
- **Every server reads its whole directory**, which takes minutes on a directory of a few GB, and Cloud Assistant kills the script after 30 minutes.

### `aca deploy`

aca first downloads, extracts and pre-checks on every server at the same time; once every server passes, it goes one server at a time: stop the site or service → back up the files about to be overwritten to `<root>.bak-<time>` → copy over → start it again → check it → delete backups beyond the latest `keep`.

- **Deploys are incremental**: whatever is in the package gets overwritten (except `exclude`), and files removed from the package are not deleted from the server.
- **aca starts the site and its app pool after a deploy**, even if they had been stopped by hand; if a service was stopped before the deploy, aca doesn't start it, since on a standby server a service is often stopped on purpose.
- **The check after starting**: aca requests the site's home page on the server itself. If the page returns a 5xx or is unreachable and the result differs from before the deploy or rollback, aca reports an error and stops before the next server. A redirect to another site only shows the redirect's status code, which says nothing about whether the application started. A service that isn't back in the state it was in before the deploy fails too.
- **If a rollback reports `Files restored, but`, check that server before retrying**: aca has already restored its files, so retrying could roll it back too far or put the same faulty version on other servers.

#### Pre-check

When the pre-check fails on any server, aca deploys to none of them:

- **The package looks like a source directory, has an environment config at its root that isn't in `exclude` or looks like the wrong site or service, or there isn't enough disk space**.
- **A path to deploy is a file on one side and a directory on the other**.
- **The package has files older than the copies on the server**: usually an old build was picked up, or someone edited files on the server.
- **Assembly references would fail to load after the deploy**: aca resolves the references of every assembly in bin the way the runtime does, through the binding redirects and the GAC, and blocks when this deploy breaks a reference that resolved before or new code references a version that doesn't match bin, usually because a NuGet package was upgraded without its binding redirects. Such problems don't stop the site from starting; they fail only when that code runs, so the home page check misses them. An assembly that new code references but that is in neither bin nor the GAC only gets a warning.
- **The server lacks the .NET Framework version the package needs, or the app pool has the wrong bitness** (checked only for .NET Framework programs).

For the last three, add `-f` to deploy anyway once you're sure it's fine.

#### Environment config

The environment config is a site's `web.config` or a service's `*.exe.config` (every one at the package root counts). It holds per-server values such as connection strings, so the server's copy is the one that counts, and aca refuses a package with one at its root: list it in `exclude`, or set `overwriteConfig` to deploy it whole.

- **When the package carries the environment config, aca merges the parts the build decides into the server's copy**: assembly binding redirects, the `system.codedom` compilers, Entity Framework `providers` and `compilation` `assemblies` entry by entry, `startup` whole, and only the value of `targetFramework`; connection strings, `appSettings` and everything else, and every byte outside the changes, stay as they were. The pre-check lists every change, and `aca rollback` restores the server's copy too.
- **The `web.config` of ASP.NET Core is generated at publish, so aca deploys it whole like any other file**: settings added to the server's copy, such as `environmentVariables`, are overwritten; keep per-server values in `appsettings.<environment>.json` (listed in `exclude`) or in the server's environment variables.

#### Load balancer

For a site with a load balancer, aca sets each server's weight in the server group to 0 before deploying to it, so the load balancer sends it no requests while the site is stopped (including those for other sites on this server group); once the server deploys successfully, aca restores the weight and moves on to the next one. Rollbacks and `aca reboot` do the same.

- **aca only takes a server out while another server in the group is taking traffic**, but the health status APIs lag behind the load balancer's own judgment by a minute or two: aca cannot see that another server has just failed and takes this one out anyway.
- **Connections already established through layer-4 listeners (CLB TCP/UDP, NLB) break when the site stops**, even with connection draining turned on; layer-7 listeners forward each request on its own and are not affected.
- **A server that fails after its site was stopped stays out of the load balancer**: the load balancer's health check may not probe this site, so putting it back could send users to a site that didn't start.
- **Server groups aca can't handle**: a server in the group on several ports, an ALB server group or NLB instance with cross-zone load balancing turned off, or a server group with IP version affinity turned on. aca can't tell where the traffic goes once a server is out, so it reports an error and deploys to no server.

#### After a failed deploy

When a server fails, aca doesn't deploy to the servers after it, and no overwritten files are rolled back automatically. Whether you undo this deploy or fix it and deploy again, first run `aca rollback <site> --check`: if `undo` marks this deploy (the deploy ID is its start time in UTC), roll back first; if it marks an earlier deploy, no server got this one and there is nothing to roll back.

> [!WARNING]
> If you deploy again without rolling back first, the servers that got this deploy back up its files, so a rollback afterwards only takes them back to this deploy, not to the version before it.

- **When aca reports `the script may still be running on the server` or is killed or stopped with Ctrl+C**, check the deploy log with `aca status` before deciding whether to roll back. A deploy script can run for up to 30 minutes.
- **If Cloud Assistant kills the script at its 30-minute limit**, the site or service may be left stopped, files may be half overwritten, and no log entry is written. If `aca rollback <site> --check` shows this server would roll back this deploy, roll back; otherwise its files are untouched, so start it again with:

  ```sh
  aca run <instance> "Start-WebAppPool (Get-Website '<site>').applicationPool; Start-Website '<site>'"
  aca run <instance> "Start-Service '<service>'"   # for a service
  ```

- **For a site with a load balancer, in the cases above the server being worked on stays out of the load balancer**: once its sites work, put it back with `aca lb restore <site> <instance>`.

### `aca reboot`

After installing something that needs a restart, such as .NET Framework or Windows updates, restart servers with `aca reboot <instance...>`. aca restarts them in the order given, one server at a time, and moves on only once that server is back:

- **Where configured sites on this server have a load balancer, aca first takes the server out of those server groups** and puts it back once the server is back; load balancers of sites that aren't in the config are unknown to aca and left alone.
- **The server is back once the configured sites' home pages show no new 5xx or connection failures, the services that were running before the restart are running again, and Windows has finished installing updates** (after a cumulative update, Windows restarts once more on its own after the first boot); if it isn't after 15 minutes, aca stops with an error, and a server taken out of load balancers stays out.
- **A restart after installing updates installs them both before shutting down and while starting up, and can take tens of minutes**; aca waits up to 60 minutes.

### `aca certs`

On every server of the configured sites, aca does a TLS handshake on the server itself for each HTTPS binding of every running site, configured or not, and lists the certificate actually served with the days it has left. It exits non-zero if a certificate is expired, expires within 30 days, doesn't cover the binding's host name or the handshake fails, so it can run as a scheduled task.

### `aca certs replace`

**If any configured site runs on a managed instance, specify the servers with `--instances`**, e.g. `aca certs replace ./a.pfx --instances web1 office --check`. You can select only servers of configured sites. If all are ECS instances, aca selects all by default. With a PFX or `--from-cloud`, aca sends the private key to every selected server, even with `--check` and even if no binding matches.

On the selected servers, aca switches every HTTPS binding that uses a certificate with the same subject name (e.g. `*.a.com`) to this certificate, sites missing from the config included; the old certificates stay on the servers.

- **It switches HTTP.sys binding entries, not sites**: non-SNI bindings share one IP:port entry, so switching one of those sites switches them all; `--check` lists the sites on each entry.
- **When an entry to switch carries HTTP.sys settings beyond the IIS defaults** (client certificate negotiation, revocation checks and the like), aca reports an error, switches nothing on that server and leaves the servers after it alone, `--check` included: switching would drop those settings, so switch such entries by hand.
- **Windows Server 2016 and earlier can't open AES-encrypted PFX files** (OpenSSL 3's default) and report a wrong password instead; re-export with `openssl pkcs12 -export -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1`.

## Disclaimer

> [!CAUTION]
> aca stops and overwrites production sites, and restarts servers. Get it working on a test site first, run `--check` before every deploy, and keep the AccessKey safe.

This software is provided "as is" under the MIT license, without warranty of any kind; see [LICENSE](LICENSE).
