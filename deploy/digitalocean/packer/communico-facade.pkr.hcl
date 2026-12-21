packer {
  required_plugins {
    digitalocean = {
      source  = "github.com/digitalocean/digitalocean"
      version = "= 1.4.1"
    }
  }
}

variable "communico_version" {
  type        = string
  description = "Published Communico GitHub release tag (vX.Y.Z)."

  validation {
    condition     = can(regex("^v[0-9]+\\.[0-9]+\\.[0-9]+$", var.communico_version))
    error_message = "Use a Communico release tag in the form vX.Y.Z."
  }
}

variable "region" {
  type    = string
  default = "nyc3"
}

locals {
  release_base = "https://github.com/thrudhame/communico/releases"
  latest_url   = "${local.release_base}/latest/download"
  release_url  = "${local.release_base}/download/${var.communico_version}"
  cloud_config = yamldecode(replace(file("${path.root}/../cloud-init-facade.yaml"), local.latest_url, local.release_url))
  image_config = merge(local.cloud_config, {
    write_files = [
      for entry in local.cloud_config.write_files : merge(entry, {
        content = entry.path == "/etc/update-motd.d/99-communico-facade" ? file("${path.root}/first-boot-motd.sh") : entry.content
      })
    ]
    # Install and enable the service without opening setup on the build Droplet.
    runcmd = [for command in local.cloud_config.runcmd : concat(command, ["image"])]
  })
}

source "digitalocean" "facade" {
  image                     = "ubuntu-24-04-x64"
  region                    = var.region
  size                      = "s-1vcpu-1gb"
  snapshot_name             = "communico-facade-${var.communico_version}-{{timestamp}}"
  ssh_username              = "root"
  ssh_clear_authorized_keys = true
  user_data                 = "#cloud-config\n${yamlencode(local.image_config)}"
}

build {
  sources = ["source.digitalocean.facade"]

  provisioner "shell" {
    inline = [
      "set -eu",
      "cloud-init status --wait",
      "test -x /usr/local/bin/communico",
      "test ! -e /var/lib/communico/communico.toml",
      "systemctl is-enabled communico-facade.service",
      "apt-get clean",
      "rm -f /root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys /etc/ssh/ssh_host_*",
      "cloud-init clean --logs --seed",
      "truncate -s 0 /etc/machine-id",
      "ln -sf /etc/machine-id /var/lib/dbus/machine-id",
    ]
  }
}
