# MacBook Battery & Charge Limit (GNOME Shell Extension)

Extension GNOME Shell (45 à 48) sobre et graphique pour les MacBook Intel sous Linux (Debian/Ubuntu) :
- **Icône dynamique dans la barre** : prise de courant dédiée (`ac-plug-symbolic.svg`) lorsque le Mac fonctionne sur secteur uniquement (charge bloquée), icône de charge ou de batterie sinon.
- **État alimentation & puissance** : indique si le Mac est sur secteur uniquement, en charge ou sur batterie, avec la puissance instantanée (W), la tension (V) et la température (°C).
- **Santé de la batterie** : barre graphique + pourcentage de santé (`charge_full / charge_full_design`) et nombre de cycles.
- **Limite de charge SMC (20 % à 100 %)** : curseur + raccourcis (`60 %`, `70 %`, `75 %`, `80 %`, `100 %`) avec persistance au redémarrage.

## Prérequis système (important)

L'extension GNOME est une **interface graphique** : elle lit `/sys/class/power_supply/BAT0` et `ADP1`, et pilote le SMC via `/usr/local/bin/macbook-charge-limit`.

Sur une machine déjà configurée, rien d'autre n'est nécessaire. En revanche, sur une **nouvelle installation Linux**, l'extension seule ne suffit pas — il faut :

1. **Drivers noyau** : aucun driver spécial à compiler. Les modules standards du noyau Linux (`sbs` / `sbshc` et `ac`) suffisent.
2. **Binaire SMC** : `/usr/local/bin/macbook-charge-limit` (qui lit/écrit les clés SMC `BCLM` et `BFCL` avec `CAP_SYS_RAWIO` / root).
3. **Service systemd au boot** (`macbook-charge-limit.service`) + `/etc/macbook-charge-limit.conf` (`LIMIT=80`) pour réappliquer la limite à chaque démarrage (le SMC pouvant réinitialiser `BCLM`/`BFCL` après coupure totale ou reset SMC).
4. **Droits `sudo` sans mot de passe** pour permettre à l'extension d'exécuter `macbook-charge-limit` et de mettre à jour `/etc/macbook-charge-limit.conf` sans invite interactive :
   ```sudoers
   youruser ALL=(root) NOPASSWD: /usr/local/bin/macbook-charge-limit, /usr/bin/tee /etc/macbook-charge-limit.conf
   ```

## Installation manuelle

```bash
mkdir -p ~/.local/share/gnome-shell/extensions/macbook-battery@olivier.local
cp -r extension.js metadata.json stylesheet.css icons ~/.local/share/gnome-shell/extensions/macbook-battery@olivier.local/
gnome-extensions enable macbook-battery@olivier.local
```

Sous GNOME Wayland, fermez puis rouvrez votre session après la première installation pour que GNOME Shell détecte l'extension.
