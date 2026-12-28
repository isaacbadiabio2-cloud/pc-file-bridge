#!/usr/bin/env python3
"""
PC File Bridge - émetteur Bluetooth série (SPP) pour Windows, sans dépendance.

Pourquoi ce fichier ?
  Un navigateur ne peut pas émettre de fichiers en Bluetooth (Web Bluetooth = GATT
  uniquement). En revanche, quand le PC et un autre appareil sont appairés en
  « port série Bluetooth » (SPP), Windows crée un port COM virtuel. Ce script
  écrit sur ce port le format attendu par bluetooth-spp.js, qui tourne dans le
  navigateur du PC : le fichier arrive ensuite dans la même file d'attente que
  les envois Wi-Fi / USB (PIN, progression, SHA-256, aucun écrasement).

Utilisation :
  python bt_sender.py --list
  python bt_sender.py --port COM7 --file photo.jpg

Format de trame (défini dans bluetooth-spp.js) :
  FILE <nom_encodé_en_base64> <taille_en_octets>\n
  <exactement "taille" octets bruts du fichier>
  END\n

Aucun pip install : on appelle directement l'API Win32 avec ctypes.
"""

import argparse
import base64
import ctypes
import os
import sys
from ctypes import wintypes

if sys.platform != "win32":
    sys.exit("Cet émetteur utilise les ports COM Windows (ctypes/Win32).")


def list_com_ports():
    """Lit la liste des ports série (dont les ports Bluetooth SPP) du registre."""
    import winreg
    key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DEVICEMAP\SERIALCOMM")
    ports = []
    index = 0
    while True:
        try:
            _, value, _ = winreg.EnumValue(key, index)
            ports.append(value)
            index += 1
        except OSError:
            break
    winreg.CloseKey(key)
    return ports


def open_port(port_name):
    """Ouvre un port COM en écriture avec CreateFileW (API Win32)."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create_file = kernel32.CreateFileW
    create_file.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    create_file.restype = wintypes.HANDLE
    kernel32.WriteFile.argtypes = [
        wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
    ]
    kernel32.WriteFile.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

    # Le préfixe \\.\ est obligatoire pour ouvrir un port COM sous Windows.
    path = port_name if port_name.startswith("\\\\.\\") else "\\\\.\\" + port_name
    handle = create_file(path, 0x40000000, 0, None, 3, 0, None)  # GENERIC_WRITE, OPEN_EXISTING
    if handle == wintypes.HANDLE(-1).value or not handle:
        raise OSError(f"Impossible d'ouvrir {port_name} (erreur Win32 {ctypes.get_last_error()}). "
                      "Vérifiez le nom du port et l'appairage Bluetooth.")
    return kernel32, handle


def write_all(kernel32, handle, data):
    """Écrit tous les octets, même si Windows ne les accepte pas d'un seul coup."""
    written = wintypes.DWORD()
    buffer = (ctypes.c_char * len(data)).from_buffer_copy(data)
    ok = kernel32.WriteFile(handle, buffer, len(data), ctypes.byref(written), None)
    if not ok or written.value != len(data):
        raise OSError(f"Écriture incomplète sur le port série ({written.value}/{len(data)} octets).")


def send_file(port_name, file_path, chunk_size=1024):
    size = os.path.getsize(file_path)
    if size == 0:
        raise ValueError("Le fichier est vide.")
    # Le nom est encodé en base64 UTF-8 pour éviter les espaces / accents dans l'en-tête.
    name = os.path.basename(file_path).replace("\n", "").replace("\r", "")
    name_b64 = base64.b64encode(name.encode("utf-8")).decode("ascii")
    header = f"FILE {name_b64} {size}\n".encode("ascii")

    print(f"Envoi de « {name} » ({size} octets) sur {port_name}…")
    kernel32, handle = open_port(port_name)
    try:
        write_all(kernel32, handle, header)
        with open(file_path, "rb") as source:
            sent = 0
            while True:
                block = source.read(chunk_size)
                if not block:
                    break
                write_all(kernel32, handle, block)
                sent += len(block)
                print(f"\r  {sent} / {size} octets", end="", flush=True)
        write_all(kernel32, handle, b"END\n")
        print("\n✓ Trame terminée. Le navigateur du PC doit maintenant afficher le fichier.")
    finally:
        kernel32.CloseHandle(handle)


def main():
    parser = argparse.ArgumentParser(description="Émetteur Bluetooth SPP pour PC File Bridge")
    parser.add_argument("--list", action="store_true", help="Lister les ports COM disponibles")
    parser.add_argument("--port", help="Port COM du téléphone appairé, ex. COM7")
    parser.add_argument("--file", help="Chemin du fichier à envoyer")
    args = parser.parse_args()

    if args.list:
        ports = list_com_ports()
        print("Ports série détectés :")
        for p in ports:
            print("  " + p)
        if not ports:
            print("  (aucun — appairez d'abord l'appareil en profil port série Bluetooth)")
        return

    if not args.port or not args.file:
        parser.error("--port et --file sont requis (ou utilisez --list).")
    try:
        send_file(args.port, args.file)
    except (OSError, ValueError) as exc:
        sys.exit("ERREUR : " + str(exc))


if __name__ == "__main__":
    main()
