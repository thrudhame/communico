# Run a Communico Facade on DigitalOcean

A Facade gives your existing Communico Home a public entry point. Choose one
of the launch methods below, then pair the new Facade with Home in your browser.
All three methods use Ubuntu 24.04 LTS (x86_64) and verify the binary against
the checksum from the same [Communico release](https://github.com/thrudhame/communico/releases).
Use a release that lists the Linux binary among its assets.

The first-run wizard uses plain HTTP and is open to anyone who can reach it.
Before creating a Droplet, set up a [DigitalOcean Cloud Firewall](https://docs.digitalocean.com/products/networking/firewalls/how-to/create/)
for the `communico-facade-setup` tag. Allow inbound TCP 80 only from your
trusted setup machine's public IP, TCP 8443 from Home, and TCP 22 from your
administration IP if you use SSH. Allow outbound DNS, HTTP (TCP 80 for Ubuntu
APT mirrors), and HTTPS (TCP 443) so cloud-init can fetch packages and the
release. Use a trusted network for the browser and keep both pairing codes
private.

## Option 1: Paste User Data in the DigitalOcean Control Panel

1. Choose **Create Droplet**, then select Ubuntu 24.04 LTS (x86_64). A Basic
   Droplet with 1 vCPU and 1 GB RAM is enough to start. Select your SSH key and
   add the `communico-facade-setup` tag.
2. In the advanced options, enable **Add Initialization scripts** (User Data).
   Paste the full [cloud-init-facade.yaml](cloud-init-facade.yaml), including
   the `#cloud-config` line.
3. Create the Droplet and copy its public IPv4 address. Allow a few minutes
   for cloud-init to install and start Communico.

## Option 2: Launch with `doctl`

Install [doctl](https://docs.digitalocean.com/reference/doctl/how-to/install/)
and authenticate with `doctl auth init`. From the Communico checkout, run:

```sh
./deploy/digitalocean/create-droplet.sh --ssh-keys YOUR_SSH_KEY_ID
```

The launcher adds the `communico-facade-setup` tag and defaults to
`communico-facade`, `nyc3`, `s-1vcpu-1gb`, and the latest release. Override
these with `--name`, `--region`, `--size`, and `--version vX.Y.Z`. Use
`--dry-run` to print the command without creating anything. `--ssh-keys`
accepts comma-separated IDs or fingerprints; without it, DigitalOcean uses
its default password-based access. The launcher prints the pairing URL once
the Droplet is active. Cloud-init may still be finishing.

## Option 3: Build a Packer image for Marketplace

Install [Packer](https://developer.hashicorp.com/packer/install) and set
`DIGITALOCEAN_TOKEN` in your environment. From the Communico checkout, run
these commands with a published release tag:

```sh
cd deploy/digitalocean/packer
packer init .
packer build -var 'communico_version=vX.Y.Z' .
```

Packer creates a temporary Droplet, bakes the verified binary, service,
firewall rules, and login banner into a snapshot, and removes the build
Droplet. The build and snapshot can incur DigitalOcean charges.

Create a fresh Droplet from that snapshot using the `communico-facade-setup`
tag and follow the pairing steps below. The Facade starts on the first boot
without needing a binary download. To offer a public 1-Click App, follow the
[Marketplace vendor submission process](https://marketplace.digitalocean.com/vendors/getting-started-as-a-digitalocean-marketplace-vendor).

## Pair the Buoy with your Home (Lighthouse)

1. Point a DNS `A` record at the Droplet's public IPv4 address. Add an `AAAA`
   record only if you enabled public IPv6 and it reaches the Droplet. Use the
   same Matrix hostname as Home for managed HTTPS. The Home-to-Facade link can
   have its own hostname pointing at the same Droplet.
2. Open `http://<droplet-ip>/` in your browser. In the Buoy Setup Wizard,
   choose **Set up Facade node**. Enter Home's Matrix server name and the
   Facade link URL (for example, `https://link.example.org:8443`). Keep the
   link port at `8443`. Choose **Continue to pairing**.
3. Copy the **Facade code** from the Buoy wizard into Home's admin UI under
   **Facade & TLS > Pair a facade**. Choose **Generate Home code**.
4. Copy the **Home code** back into the Buoy wizard and choose **Complete &
   start facade**. Restart Home as prompted and check that **Facade & TLS**
   shows the Facade as paired.
5. For [managed HTTPS](../../docs/FACADE.md#managed-facade-https), allow public
   TCP 80 for ACME and TCP 443 for HTTPS after setup closes. Allow public TCP
   8448 if you use a separate federation listener. Keep TCP 8443 reachable
   from Home.

If you sign in over SSH, the login banner shows the setup URL before pairing
and the service status command afterward. To troubleshoot provisioning, run
`sudo cloud-init status --long` and `sudo journalctl -u communico-facade`.
