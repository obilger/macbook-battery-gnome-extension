# MacBook Battery & Charge Limit (GNOME Shell Extension)

Extension GNOME Shell (45 à 48) sobre et graphique pour les MacBook Intel sous Linux (Debian/Ubuntu) :
- **Icône dynamique dans la barre** : prise de courant dédiée (`icons/ac-plug-symbolic.svg`) lorsque le Mac fonctionne sur secteur uniquement (charge bloquée), icône de charge ou de batterie sinon.
- **État alimentation & puissance** : indique si le Mac est sur secteur uniquement, en charge ou sur batterie, avec la puissance instantanée (W), la tension (V) et la température (°C).
- **Santé de la batterie** : barre graphique + pourcentage de santé (`charge_full / charge_full_design`) et nombre de cycles.
- **Limite de charge SMC (20 % à 100 %)** : curseur + raccourcis (`60 %`, `70 %`, `75 %`, `80 %`, `100 %`) avec persistance au redémarrage.

---

## Prérequis système (drivers et outils)

1. **Drivers noyau** : aucun driver spécial à compiler. Les modules standards du noyau Linux (`sbs` / `sbshc` pour `BAT0` et `ac` pour `ADP1`) sont déjà inclus. Vérifier qu'ils sont chargés :
   ```bash
   lsmod | grep -E 'sbs|ac|applesmc'
   ls /sys/class/power_supply/
   ```
   Vous devez voir `ADP1` et `BAT0`.

2. **Binaire SMC `/usr/local/bin/macbook-charge-limit`** :
   Vérifier qu'il est présent et fonctionnel :
   ```bash
   sudo /usr/local/bin/macbook-charge-limit read
   ```
   Sortie attendue : `BCLM=80 BFCL=80` (ou `100` par défaut).

---

## Configuration complète pas à pas

### 1. Configurer le fichier de limite par défaut
```bash
sudo tee /etc/macbook-charge-limit.conf <<'EOF'
# Battery charge limit percentage.
# Valid range: 20..100
LIMIT=80
EOF
```

### 2. Créer et activer le service systemd au boot
Le SMC pouvant réinitialiser `BCLM`/`BFCL` après un arrêt complet ou un reset SMC, ce service réapplique la limite à chaque démarrage :

```bash
sudo tee /etc/systemd/system/macbook-charge-limit.service <<'EOF'
[Unit]
Description=Set Intel MacBook battery charge limit

[Service]
Type=oneshot
Environment=LIMIT=80
EnvironmentFile=-/etc/macbook-charge-limit.conf
ExecStart=/usr/local/bin/macbook-charge-limit set ${LIMIT}
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now macbook-charge-limit.service
sudo systemctl status macbook-charge-limit.service
```

### 3. Autoriser l'extension à piloter le SMC sans mot de passe (`sudoers`)
Remplacez `$USER` par votre nom d'utilisateur si besoin :

```bash
echo "$USER ALL=(root) NOPASSWD: /usr/local/bin/macbook-charge-limit, /usr/bin/tee /etc/macbook-charge-limit.conf" | sudo tee /etc/sudoers.d/macbook-charge-limit
sudo chmod 440 /etc/sudoers.d/macbook-charge-limit
sudo visudo -cf /etc/sudoers.d/macbook-charge-limit
```

Vérifier que l'exécution sans mot de passe fonctionne :
```bash
sudo -n /usr/local/bin/macbook-charge-limit read
```

### 4. Installer et activer l'extension GNOME
```bash
git clone https://github.com/obilger/macbook-battery-gnome-extension.git /tmp/macbook-battery-gnome-extension
mkdir -p ~/.local/share/gnome-shell/extensions/macbook-battery@olivier.local
cp -r /tmp/macbook-battery-gnome-extension/{extension.js,metadata.json,stylesheet.css,icons} ~/.local/share/gnome-shell/extensions/macbook-battery@olivier.local/
rm -rf /tmp/macbook-battery-gnome-extension
```

Activer l'extension :
```bash
gnome-extensions enable macbook-battery@olivier.local
```

> **Note GNOME Wayland** : lors de la première installation, fermez puis rouvrez votre session GNOME (ou redémarrez) pour que GNOME Shell détecte le nouveau dossier d'extension. Si `gnome-extensions enable` indique que l'extension n'est pas encore trouvée avant reconnexion, pré-activez-la via :
> ```bash
> gsettings set org.gnome.shell enabled-extensions "$(gsettings get org.gnome.shell enabled-extensions | sed "s/]$/, 'macbook-battery@olivier.local']/")"
> ```

---

## Commandes utiles de diagnostic

- **Vérifier l'état de l'extension** :
  ```bash
  gnome-extensions info macbook-battery@olivier.local
  ```
- **Recharger l'extension après une modification** :
  ```bash
  gnome-extensions disable macbook-battery@olivier.local && gnome-extensions enable macbook-battery@olivier.local
  ```
- **Consulter les logs GNOME Shell liés à l'extension** :
  ```bash
  journalctl -f -o cat /usr/bin/gnome-shell | grep -i macbook
  ```
- **Lire les valeurs brutes batterie / secteur** :
  ```bash
  grep -H . /sys/class/power_supply/ADP1/online /sys/class/power_supply/BAT0/{status,capacity,charge_now,charge_full,charge_full_design,current_now,voltage_now,cycle_count,temp}
  upower -i /org/freedesktop/UPower/devices/battery_BAT0
  ```
- **Tester ou réinitialiser manuellement la limite SMC** :
  ```bash
  sudo /usr/local/bin/macbook-charge-limit read
  sudo /usr/local/bin/macbook-charge-limit set 80
  sudo /usr/local/bin/macbook-charge-limit reset
  ```
