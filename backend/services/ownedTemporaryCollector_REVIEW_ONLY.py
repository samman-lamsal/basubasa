"""Owned unpublished scratch only. Invoked by the source-closed registry.
Descriptor-relative operations, no-follow opens and a persistent flock inode
prevent path replacement and concurrent collector races. No recursive deletion.
"""
import fcntl,json,os,pathlib,re,stat,sys,time,uuid

RELEASE_APPROVED_IN_SOURCE = False

def collect(root,ident,now):
    if not RELEASE_APPROVED_IN_SOURCE:
        raise PermissionError('TEMP_COLLECTOR_NOT_RELEASED')
    if not re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}',ident):
        raise ValueError('INVALID_TEMP_ID')
    if not os.path.isabs(root) or os.path.realpath(root)!=root:
        raise ValueError('INVALID_TEMP_ROOT')
    opened=[]
    def directory(name,base=None):
        fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=base);opened.append(fd)
        s=os.fstat(fd)
        if s.st_uid!=os.getuid() or s.st_mode&0o077:raise ValueError('UNSAFE_DIRECTORY')
        return fd
    def read(name,base):
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=base)
        try:
            s=os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_uid!=os.getuid() or s.st_size>2048:raise ValueError('UNSAFE_RECORD')
            return json.loads(os.read(fd,2049))
        finally:os.close(fd)
    def receipt(base,state):
        temp=ident+'.'+str(uuid.uuid4())+'.tmp'
        fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=base)
        try:
            data=json.dumps({'id':ident,'state':state,'at':now}).encode();os.write(fd,data);os.fsync(fd)
        finally:os.close(fd)
        os.replace(temp,ident+'.json',src_dir_fd=base,dst_dir_fd=base);os.fsync(base)
    try:
        top=directory(root);active=directory('active',top);quarantine=directory('quarantine',top);receipts=directory('receipts',top);locks=directory('locks',top)
        lock=os.open(ident+'.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600,dir_fd=locks);opened.append(lock)
        s=os.fstat(lock)
        if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_uid!=os.getuid():raise ValueError('UNSAFE_LOCK')
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return 'claimed_elsewhere'
        try:os.stat(ident,dir_fd=quarantine,follow_symlinks=False)
        except FileNotFoundError:
            try:
                source=directory(ident,active);lease=read('lease.json',source)
            except FileNotFoundError:
                try:
                    prior=read(ident+'.json',receipts)
                    if prior.get('id')==ident and prior.get('state') in ('deleting','deleted'):
                        receipt(receipts,'deleted');return 'deleted'
                except FileNotFoundError:pass
                return 'not_found'
            if lease.get('id')!=ident or lease.get('state') not in ('active','released') or type(lease.get('pid')) is not int or lease['pid']<1:
                raise ValueError('UNPROVEN_OWNER')
            if type(lease.get('expiresAt')) is not int or type(lease.get('createdAt')) is not int or not 1000<=lease['expiresAt']-lease['createdAt']<=86400000:
                raise ValueError('INVALID_LEASE')
            if lease['state']=='active':
                if lease['expiresAt']>now:return 'active'
                try:os.kill(lease['pid'],0);return 'active'
                except ProcessLookupError:pass
                except PermissionError:return 'active'
            os.rename(ident,ident,src_dir_fd=active,dst_dir_fd=quarantine);os.fsync(active);os.fsync(quarantine)
        q=directory(ident,quarantine);entries=os.listdir(q)
        if any(n not in ('raw.upload','normalized.mp4','lease.json') for n in entries):return 'quarantined_unknown_file'
        if 'lease.json' in entries:
            if read('lease.json',q).get('id')!=ident:raise ValueError('UNPROVEN_OWNER')
        else:
            prior=read(ident+'.json',receipts)
            if prior.get('id')!=ident or prior.get('state')!='deleting':raise ValueError('MISSING_DELETE_RECEIPT')
        for name in entries:
            s=os.stat(name,dir_fd=q,follow_symlinks=False)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_uid!=os.getuid():return 'quarantined_identity'
        receipt(receipts,'deleting')
        # Private quarantine plus flock: no upload writer can reopen these paths.
        for name in entries:os.unlink(name,dir_fd=q)
        os.fsync(q);os.rmdir(ident,dir_fd=quarantine);os.fsync(quarantine)
        receipt(receipts,'deleted');return 'deleted'
    finally:
        for fd in reversed(opened):os.close(fd)

if __name__=='__main__':
    try:
        if len(sys.argv)!=4:raise ValueError('ARGUMENTS')
        result=collect(sys.argv[1],sys.argv[2],int(sys.argv[3]));print(json.dumps({'outcome':result}))
    except Exception:
        print(json.dumps({'outcome':'quarantined_unverified'}));sys.exit(1)
