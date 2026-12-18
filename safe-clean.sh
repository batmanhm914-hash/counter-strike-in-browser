#!/data/data/com.termux/files/usr/bin/bash

set -e

echo "=== SAFE CLEANUP ==="
echo "Project: $PWD"

if [ "$PWD" != "$HOME/counter-strike-in-browser" ]; then
  echo "ERROR: Wrong project directory"
  exit 1
fi

echo
echo "1. Removing Vite temporary cache..."
rm -rf node_modules/.vite

echo
echo "2. Removing generated build output..."
rm -rf dist

echo
echo "3. Removing generated wavedash build..."
rm -rf dist-wavedash

echo
echo "4. Checking project size..."
du -sh .

echo
echo "=== CLEANUP COMPLETE ==="
echo "Source files, settings, assets and backups were preserved."
