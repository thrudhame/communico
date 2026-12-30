# Communico

**Matrix homeserver for the rest of us.**

Running your own messaging server shouldn't have to become a second job.
With Communico, you can give your family, friends or community a place to
chat on your own domain. You manage the server in a browser. Everyone else
just signs in with a Matrix app like Element X.

[Skip to installation](#install-communico)

<table>
  <thead>
    <tr>
      <th width="26%">What you might be thinking</th>
      <th>How Communico helps</th>
      <th width="25%">Click to enlarge</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>"I'm not a sysadmin."</td>
      <td>The setup wizard guides you through each step in your browser. You can create accounts and change settings there, too.</td>
      <td align="center"><a href="docs/screenshots/setup-welcome.webp"><img src="docs/screenshots/setup-welcome.webp" width="176" alt="Setup wizard with Home server selected"></a></td>
    </tr>
    <tr>
      <td>"I don't want to maintain a database server."</td>
      <td>The database is built in. The dashboard shows how much disk space your server and its media cache use.</td>
      <td align="center"><a href="docs/screenshots/admin-overview.webp"><img src="docs/screenshots/admin-overview.webp" width="176" alt="Dashboard showing storage and media cache usage"></a></td>
    </tr>
    <tr>
      <td>"I can't open ports on my home router."</td>
      <td>Pair your Home server with a public server called a Facade. Home connects out to the Facade, and your friends connect there too.</td>
      <td align="center"><a href="docs/screenshots/setup-facade.webp"><img src="docs/screenshots/setup-facade.webp" width="176" alt="Facade setup with a public address and automatic HTTPS"></a></td>
    </tr>
    <tr>
      <td>"I want my family and friends to use it."</td>
      <td>Create an account for each person. They can chat on their phones or computers. New chat rooms on your server use end-to-end encryption by default.</td>
      <td align="center"><a href="docs/screenshots/admin-users.webp"><img src="docs/screenshots/admin-users.webp" width="176" alt="User directory with a Create user button and individual Matrix IDs"></a></td>
    </tr>
    <tr>
      <td>"What if I lose my server?"</td>
      <td>Turn on automated encrypted backups in <strong>Admin &gt; Backups</strong> to local storage, a NAS (SMB/NFS), S3, SFTP, or WebDAV on schedules as often as every 15 minutes. Restore directly from the setup wizard or the <a href="docs/BACKUP.md">recovery CLI</a>.</td>
      <td align="center"><a href="docs/screenshots/admin-backup.webp"><img src="docs/screenshots/admin-backup.webp" width="176" alt="Backup settings in the Admin UI"></a></td>
    </tr>
    <tr>
      <td>"I don't want another cloud subscription."</td>
      <td>Run Home on a Linux machine you already own. You can keep chats on your local network without renting a server.</td>
      <td align="center"><a href="docs/screenshots/setup-home.webp"><img src="docs/screenshots/setup-home.webp" width="176" alt="Home setup ready to start with encryption on and federation off"></a></td>
    </tr>
    <tr>
      <td>"My friends already use other Matrix servers."</td>
      <td>Turn on federation to share rooms and exchange messages across servers. Your friends can keep their existing accounts.</td>
      <td align="center"><a href="docs/screenshots/admin-federation.webp"><img src="docs/screenshots/admin-federation.webp" width="176" alt="Federation panel listing other Matrix servers"></a></td>
    </tr>
  </tbody>
</table>

## Install Communico

**Running Proxmox in your homelab?** Get Communico up and running with a
[one-line install script](https://scripts-underground.org/lxc/communico/).
Finish setup in your browser.

**On Windows or macOS?** Use [Docker Desktop](docs/INSTALL.md#docker-and-podman)
to run Communico on your computer.

**On Linux?** Follow the steps below, [set up a service](docs/INSTALL.md#linux-service)
or use [Docker or Podman](docs/INSTALL.md#docker-and-podman).

1. Download Communico v0.2.0 for Linux:
   [Intel/AMD 64-bit](https://github.com/thrudhame/communico/releases/download/v0.2.0/communico-linux-x86_64)
   or [ARM64](https://github.com/thrudhame/communico/releases/download/v0.2.0/communico-linux-arm64).
   Save it as `communico` in a new private folder in your home directory.
2. Open a terminal in that folder and run:

   ```sh
   chmod +x communico
   COMMUNICO_SETUP_BIND=127.0.0.1 COMMUNICO_SETUP_PORT=8000 ./communico
   ```

3. Leave the terminal open. Visit [http://127.0.0.1:8000/](http://127.0.0.1:8000/)
   and choose **Home server** (or **Restore from backup** to recover an existing
   server). Pick a domain you control (it's permanent) and create your first
   account. The Admin UI defaults to the same port (`8000`) so your dashboard
   opens at the same address when setup finishes.

## Make yourself at home

Your domain is part of everyone's Matrix address. If you choose `haven.example`
and create an account for Mira, her address is `@mira:haven.example`. She
can give that address to friends just like an email address.

You can switch between Matrix apps or use several at once with the same
account, like FluffyChat on your phone and Cinny in your browser. To read
older encrypted messages in a new app, you may need to verify it from
another device or use your recovery key.

Communico keeps accounts, rooms and uploaded files on the machine you run it
on. With the commands above, they live in the folder you started it from.
To start it again, run `./communico` from that same folder.

## Stay in control

In the [Admin UI](docs/ADMINISTRATION.md#admin-ui), open **Users** to create
accounts or sign a lost phone out. **Overview** shows how much space you're
using. If disk space is tight, you can
[limit the media cache](docs/PRIVACY.md#media-privacy-and-caching)
without deleting anyone's uploads.

## Privacy by default

New chat rooms you create on Communico use end-to-end encryption by default.
Your devices encrypt and decrypt the messages. The servers still see room
names, who's in each room and when each person sends a message.
[See what stays visible](docs/PRIVACY.md#what-servers-can-see).

## Take home with you

Want to check messages away from home? You can make Home reachable over
[HTTPS on your domain](docs/INSTALL.md#matrix-discovery), or
[pair it with a Facade](deploy/digitalocean/README.md)
if you can't open ports on your router.

The Facade runs on a public machine you trust. It stores copies of selected
account and room data. With [roaming set up](docs/FACADE.md#lan-https-and-roaming),
your phone can use the same sign-in on home Wi-Fi and on mobile data.

## Be part of something bigger

Your book club can share a room even if every member uses a different Matrix
server. That's federation. Once you've set up
[server discovery](docs/INSTALL.md#matrix-discovery) and enabled federation,
invite people by their Matrix addresses. If you only want people on your own
server to chat together, leave federation off.

## Plan for the unexpected

Open **Admin > Backups** to create a recovery kit and schedule automatic,
incremental, encrypted backups to local folders, SMB/NFS mounts, S3-compatible
storage, SFTP, or WebDAV as often as every 15 minutes, with per-destination
retention, storage checks, restore drills, alerts, and an optional toggle to
include managed HTTPS certificates and ACME keys. When replacing a machine,
choose **Restore from backup** in the setup wizard or run the offline
[recovery CLI](docs/BACKUP.md). Keep your server recovery kit separate from
the server, and make sure each person saves their own Matrix chat recovery key:
a server backup alone cannot unlock end-to-end encrypted chat history.

## Documentation

- **Run a server:** [Installation](docs/INSTALL.md), [administration](docs/ADMINISTRATION.md),
  [Facade and roaming](docs/FACADE.md), [backup and restore](docs/BACKUP.md).
- **Understand Matrix:** [Clients and rooms](docs/MATRIX.md),
  [encryption and privacy](docs/PRIVACY.md), [notifications](docs/NOTIFICATIONS.md).
- **Develop and integrate:** [Home architecture](docs/HOME_ARCHITECTURE.md),
  [Facade architecture](docs/FACADE_ARCHITECTURE.md),
  [How Communico works](HOW-IT-WORKS.md), [Admin API](docs/API-ADMIN.md),
  [development and testing](docs/DEVELOPMENT.md),
  [backup performance](docs/BACKUP-PERFORMANCE.md).
