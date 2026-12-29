import runpy
import socket
import unittest
from pathlib import Path
from unittest.mock import patch, Mock

with patch.object(Path, "read_text", return_value='{"wired":"192.0.2.10","name":"worker.local","user":"trainer"}'):
    module = runpy.run_path(str(Path(__file__).with_name("ubuntu-ssh.py")))
resolve = module["resolve"]
wired = module["WIRED"]
known = Mock(stdout=f"{wired} ssh-ed25519 expected")
wifi = "192.0.2.42"


class Addresses(unittest.TestCase):
    @patch("socket.getaddrinfo")
    @patch("subprocess.run", side_effect=[known, known])
    def test_wired_first(self, run, dns):
        self.assertEqual(resolve(), wired)
        dns.assert_not_called()

    @patch("socket.getaddrinfo", return_value=[(None, None, None, None, (wifi, 22))])
    @patch("subprocess.run", side_effect=[known, Mock(stdout="host ssh-ed25519 wrong"),
                                         Mock(stdout=f"{wifi} ssh-ed25519 expected")])
    def test_changed_ip_requires_same_host_key(self, run, dns):
        self.assertEqual(resolve(), wifi)

    @patch("socket.getaddrinfo", side_effect=socket.gaierror())
    @patch("subprocess.run", side_effect=[known, Mock(stdout="host ssh-ed25519 wrong")])
    def test_no_trusted_endpoint(self, run, dns):
        with self.assertRaises(SystemExit):
            resolve()

    @patch("os.execv")
    @patch("subprocess.run", side_effect=[known, known, known, known])
    def test_forwards_do_not_depend_on_each_other(self, run, execute):
        for mode, flag, excluded in [("monitor", "-L", "-R"), ("worker", "-R", "-L")]:
            module["main"](mode)
            args = execute.call_args[0][1]
            self.assertIn("trainer@" + wired, args)
            self.assertIn(flag, args)
            self.assertNotIn(excluded, args)
            self.assertIn("-oStrictHostKeyChecking=yes", args)
