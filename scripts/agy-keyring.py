#!/usr/bin/python3
"""Private subprocess bridge; stdout is consumed only by the profile manager."""
import json
import sys


def main():
    try:
        import gi
        gi.require_version('Secret', '1')
        from gi.repository import Secret
        schema = Secret.Schema.new('org.freedesktop.Secret.Generic',
                                   Secret.SchemaFlags.DONT_MATCH_NAME, {
                                       'service': Secret.SchemaAttributeType.STRING,
                                       'username': Secret.SchemaAttributeType.STRING,
                                   })
        credential = Secret.password_lookup_sync(schema, {
            'service': 'gemini', 'username': 'antigravity'}, None)
        if credential is None:
            return 3
        # Never include the secret or library diagnostics in errors.
        payload = json.loads(credential)
        sys.stdout.write(json.dumps(payload))
        return 0
    except ImportError:
        print('Install python3-gi and gir1.2-secret-1 to import the desktop keyring.', file=sys.stderr)
    except Exception:
        print('Could not read the Antigravity keyring credential. Unlock your login keyring and retry.',
              file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
