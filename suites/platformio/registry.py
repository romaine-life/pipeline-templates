# PlatformIO's command line with its registry reached through Artifact Keeper (build.mjs, PIPT-87):
# the API, package records and searches, at /general/platformio-api (api.registry.platformio.org)
# and each package file at /general/platformio-dl (dl.registry.platformio.org), checked against
# the SHA-256 the package's record lists. PlatformIO has no setting for either address, so this
# sets them on its registry client and file mirrors, then runs its command line in this process.
import sys
from urllib.parse import urlparse

from platformio import http
from platformio.__main__ import main
from platformio.package.manager import _registry
from platformio.registry import client, mirror

ARTIFACTS = "https://artifacts.home.romaine.life"


class Registry(client.RegistryClient):
    def __init__(self):  # pylint: disable=super-init-not-called
        http.HTTPClient.__init__(self, [ARTIFACTS])

    # Signed-in private packages need PlatformIO's account; the suite reads public ones.
    @staticmethod
    def allowed_private_packages():
        return False

    def send_request(self, method, path, **kwargs):
        return super().send_request(method, "/general/platformio-api" + path, **kwargs)


class Files(mirror.RegistryFileMirrorIterator):
    # One mirror, Artifact Keeper, and no checksum of its own: the install then checks the file
    # against the record's.
    def __next__(self):
        if self._visited_mirrors:
            raise StopIteration
        self._visited_mirrors.append(ARTIFACTS)
        return ARTIFACTS + "/general/platformio-dl" + urlparse(self.download_url).path, None


_registry.RegistryClient = Registry
_registry.RegistryFileMirrorIterator = Files
# PlatformIO first checks it can connect to GitHub or its own hosts; everything it fetches here
# comes from Artifact Keeper, whose answer is the check.
http._internet_on = lambda: True  # pylint: disable=protected-access

sys.exit(main())
