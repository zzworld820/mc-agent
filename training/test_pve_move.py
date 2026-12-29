import hashlib
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pve_move as move
from pve_train import training_settings


class Transfers(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        overrides=patch.multiple(move,ROOT=self.root,STATE=self.root/'state',PENDING=self.root/'pending')
        overrides.start()
        self.addCleanup(overrides.stop)

    def test_profile(self):
        for host in ('mac','ubuntu'):
            for size in move.ARCH:
                with patch.object(move,'HOST',host):
                    n,config=move.profile(size,dict(lr=.00015,reward='v57',batch=512))
                args=training_settings(size,n,dict(mode='mac' if host=='mac' else 'dual',sampling={size:config}))
                self.assertEqual(args.host,host)
                self.assertEqual(args.cuda_graph,host=='ubuntu')
                self.assertEqual((args.lr,args.reward),(.00015,'v57'))

    def test_files(self):
        size='XXL'
        folder=self.root/size
        folder.mkdir()
        for n in move.FILES:
            (folder/n).write_bytes(b'data')
        raw=io.BytesIO()
        with patch.object(move,'info',return_value={'paused':True,'job':{}}):
            move.send(size,raw)
        move.unpack(io.BytesIO(raw.getvalue()),self.root)
        self.assertEqual((self.root/'best.pt').read_bytes(),b'data')
        for i,bad in enumerate([raw.getvalue().replace(b'data',b'xxxx',1),b'../file 3\n',b'end\n',raw.getvalue()[:18]]):
            dest=self.root/str(i)
            dest.mkdir()
            with self.assertRaises(ValueError): move.unpack(io.BytesIO(bad),dest)

    def test_handoff(self):
        for failure in (None,'transfer','start','offline'):
            own={'mac':True,'ubuntu':False}
            running=own.copy()
            def rpc(host,op,size):
                if op=='info':
                    if failure=='offline' and running['ubuntu']: raise ValueError('SSH')
                    return dict(owns=own[host],steps=123,paused=not running[host])
                if op=='pause':
                    running[host]=False
                    return 123
                if op=='detach':
                    self.assertFalse(running[host])
                    own[host]=False
                if op=='attach':
                    self.assertFalse(any(own.values()))
                    own[host]=True
                if op=='start':
                    self.assertFalse(any(running.values()))
                    running[host]=True
                    if host=='ubuntu' and failure in ('start','offline'):raise ValueError('error')
            with patch.object(move,'call',side_effect=rpc),patch.object(move,'transfer',side_effect=ValueError if failure=='transfer' else None):
                if failure:
                    with self.assertRaises(ValueError):move.move('3XL','mac')
                else:move.move('3XL','mac')
                self.assertEqual(running,own)
                self.assertEqual(running['mac'],failure in ('transfer','start'))
                self.assertEqual(move.PENDING.exists(),failure=='offline')
