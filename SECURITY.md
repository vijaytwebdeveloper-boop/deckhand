# Security

## Reporting a problem

Please do not open a public issue. Use **Security → Report a vulnerability** on GitHub: only the maintainers can read it.
Only the newest version gets fixes. To update, run the install line from the README again.

## What the panel protects, and what it does not

- **The panel is root on its server.** It controls Docker. Whoever signs in as an admin, or can read `.env` and `data/`, controls the server and the servers connected to it.
- **Members** can deploy any code and run commands in the apps, and can read the variables of every app. They cannot use host folders, privileged containers, the host's network or raw proxy rules. Containers are not a perfect wall: do not make somebody a member whom you would not trust with your apps.
- **Viewers** see the state and the logs, no variables. An app that prints a secret into its log shows it to viewers too.
- **Apps share one network.** They can reach each other's ports and the panel's sign-in page, so a database needs a password. The other services of a Compose app stay on a network of their own, unless you connect them.
- **Cloud servers:** apps can reach the provider's metadata address (`169.254.169.254`). Give the server's cloud account no permissions it does not need.
- Variables, tokens and keys are stored encrypted (AES-256-GCM) with `SECRET_KEY` from `.env`. Backups of databases and folders are **not** encrypted.
- Wrong passwords are limited per visitor and user name. Open the panel only over HTTPS.
