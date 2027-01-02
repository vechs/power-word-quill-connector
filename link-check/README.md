# Optional Foundry link syntax service

This separate plugin checks a chosen piece of text using the same wiki-link syntax as the Foundry module. A valid input such as `Cast [[Fireball|Spell]]` returns unchanged. The service rejects malformed syntax and inline rolls. It never contacts Foundry, resolves names or verifies document permissions. It has no campaign access and accepts up to 65,536 UTF-8 bytes.

## Install

Generate a separate high-entropy printable bearer of at least 32 characters for this service. Mount it read-only as `/run/secrets/link-check` on the server and the service. Keep relay and user keys separate. With Node 22 installed, run `node link-check/service.mjs` from this checkout. It listens on loopback port 8811. Alternatively build the service image from the repository root and run it with the same secret readable by the image's node user. The image listens on port 8811 on its internal network. Keep it private.

```sh
podman build --ignorefile link-check/Containerfile.dockerignore -f link-check/Containerfile -t localhost/pwq-link-check:1.0.0 .
```

Copy `link-check/plugin.yaml` under `/etc/pwq/plugins/link-check/` on PWQ Server. Point `plugins.registry` at a YAML registry with this entry. Use the private service address when running in separate containers.

```yaml
directory: /etc/pwq/plugins
installed:
  - id: foundry-link-check
    manifest: link-check/plugin.yaml
    enabled: true
    required: false
    grants: [input.transform]
    service:
      endpoint: http://127.0.0.1:8811
      credentials_file: /run/secrets/link-check
```

After restarting the server, a signed-in user may explicitly POST `{"version":"1.0.0","input":"Cast [[Fireball|Spell]]."}` to `/api/v1/plugins/foundry-link-check/transform` under the server base path. Only the chosen input is sent to the service. Both internal routes require service authentication. Verify the HTTP contract with `node --test tests/link-check.test.mjs`.
