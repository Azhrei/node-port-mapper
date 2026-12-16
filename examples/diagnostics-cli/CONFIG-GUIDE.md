# Configuration guide

JSON has no comments, so the sample file `diagnostics.config.sample.json` is explained here. Pass a copy of it with `--config <file>`. Every key is optional, and a missing key takes the default shown. An unknown key or a value out of range is an error that names the key, so a typo never passes silently. A missing file means all defaults.

## `buffer`

The trace lives in memory, newest entries kept.

| Key            | Default | Meaning                                                                                                      |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `maxEntries`   | 512     | Entries kept. The oldest are dropped first.                                                                  |
| `maxBytes`     | 1 MiB   | Approximate size kept.                                                                                       |
| `maxBodyBytes` | 16 KiB  | A datagram or HTTP body longer than this is cut when recorded.                                               |
| `maxPinned`    | 64      | Entries that are never dropped. Each gateway pins its first eight (the first search and device description). |

## `redaction`

`pseudonymize` (default) replaces addresses, serial numbers, UDNs, MAC addresses, and port mapping descriptions with stable placeholders such as `private-1` and `global-1`. The kind of address stays readable. `none` keeps real values, for your own eyes only. The `--redact` option on the command line overrides this for one run.

## `fileSink`

Off by default. When `enabled`, every trace entry is also written as a JSON line, with **one set of files per gateway**, named `<baseName>.<gatewayKey>.<timestamp>.jsonl`. The key is a short hash, so file names do not show the address. Lines hold the entries as recorded, which means real addresses, so keep the directory private. Reports (printed or saved with `--out`) are the redacted form to share.

| Key               | Default            | Meaning                                               |
| ----------------- | ------------------ | ----------------------------------------------------- |
| `directory`       | `diagnostics`      | Where the files go. Created when needed.              |
| `baseName`        | `node-port-mapper` | Start of every file name. Letters, digits, `_`, `-`.  |
| `maxFileBytes`    | 1 MiB              | A new file starts before a file grows past this.      |
| `maxFileAgeHours` | 24                 | A new file starts when the current one is this old.   |
| `retention`       | see below          | Which old files are deleted. Any rule deletes a file. |

Retention, in the owner's terms: keep B files per gateway, for A days, for C gateways.

| Key                  | Default | Meaning                                                                    |
| -------------------- | ------- | -------------------------------------------------------------------------- |
| `maxAgeDays`         | 14      | Files created longer ago than this are deleted.                            |
| `maxFilesPerGateway` | 10      | Each gateway keeps only its newest files.                                  |
| `maxGateways`        | 4       | Only this many gateways keep files. The one written longest ago loses all. |

The file being written is never deleted.

## `reachability`

Off by default, and nothing leaves your machine unless you turn it on. When on, `trace` asks an outside service whether the port it mapped can be reached from the internet. The service sees your public address and the port. It never sees the report. The check tests **TCP only** and opens a temporary listener on the mapped local port, so that port must be free.

| Key        | Default       | Meaning                                                    |
| ---------- | ------------- | ---------------------------------------------------------- |
| `enabled`  | `false`       | Turns the check on.                                        |
| `service`  | `ifconfig.co` | Which entry of `services` to use.                          |
| `services` | `ifconfig.co` | Named services. Your own entries are added to the default. |

A service has `kind` (only `echoip-port` is understood), `url` (the port is appended, so it ends in `/port/`), and `minIntervalSeconds` (the least time between requests).

### The default service, and running your own

`ifconfig.co` is the public instance of the open source [echoip](https://github.com/mpolden/echoip) program. Its `GET /port/<n>` tests the port **on the address the request comes from**, so it can only be used to test yourself. The public site asks automated callers to make at most one request a minute, which is why `minIntervalSeconds` is 60.

Technical users can run their own `echoip` and point `url` at it. That removes the one a minute limit and the dependency on a public service. Start it with its `-p` option, which turns on port testing (see its README for `go install` or the Docker image). It must run on a host **outside the network you are testing**, reachable from the internet, because it has to connect back to you. Then:

```json
{
  "reachability": {
    "enabled": true,
    "service": "mine",
    "services": {
      "mine": {
        "kind": "echoip-port",
        "url": "https://checker.example.org/port/",
        "minIntervalSeconds": 1
      }
    }
  }
}
```
