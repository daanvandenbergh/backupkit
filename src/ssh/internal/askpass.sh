#!/bin/sh
# backupkit SSH_ASKPASS helper: emit the passphrase from the 0600 file the
# parent names via BACKUPKIT_PASSPHRASE_FILE. The passphrase itself never
# appears in argv or the environment.
#
# ssh-add asks again for as long as the passphrase is wrong, with a question
# that starts with "Bad passphrase". The file has only one answer, so say so
# and stop - it used to go round until the time limit, and "did not answer
# within 10000ms" does not lead anybody to the passphrase.
case "$1" in
    "Bad passphrase"*)
        echo "the passphrase in $BACKUPKIT_PASSPHRASE_FILE is wrong" >&2
        exit 1
        ;;
esac
cat "$BACKUPKIT_PASSPHRASE_FILE"
