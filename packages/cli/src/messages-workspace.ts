/**
 * The texts of what came with boxes: the boxes themselves, their packages and their repository, projects
 * that don't stay, imports and scans. `messages.ts` puts them with the others.
 */
export const workspaceEn = {
  "cmd.duplicate": "Duplicate a project: its services, their settings and their data",
  "cmd.expiry": "Show, set or clear the date a project is removed on",
  "cmd.capacity":
    "Show or set the server load past which ephemeral projects are held back. Needs login --web",
  "cmd.box": "Show a box, or change its modules, processes, hooks and editor",
  "cmd.deps": "List the packages of a box's projects, check them, or update them",
  "cmd.git": "Work with a box's Git repository: link, clone, commit, pull, push",
  "cmd.import": "Load a SQL file into a database, or an archive into a volume",
  "cmd.scan": "Show the known vulnerabilities of a service's image, or scan it now",

  "flag.person": "Make the call as the person signed in with login --web, not with the API key",
  "flag.box":
    "A box to work in, set up as static-site, node-service, php-site, drupal, python-service, ruby-service, or empty",
  "flag.withDatabase": "With --box: create its database too, mariadb, mysql or postgres",
  "flag.databaseName": "With --with-database: the database service's name. <service>-db when not given",
  "flag.detachWork": "Start it and return, without waiting for the end",
  "flag.expires":
    "Have the panel remove the project by itself: in 12h, 7d or 2w, or at a date such as 2026-12-31T18:00",
  "flag.deleteVolumes": "Delete the volumes as well when the project goes. Only an administrator may",
  "flag.keepVolumes": "Keep the volumes when the project goes",
  "flag.noData": "Copy the settings only: the copy's databases and volumes start empty",
  "flag.noDeploy": "Make the copy without deploying it",
  "flag.capacityNode": "The server these limits are for: a node, or the panel's own when not given",
  "flag.memoryLimit": "The share of the server's memory past which they are held back, in percent",
  "flag.cpuLimit": "The same for the processor",
  "flag.diskLimit": "The same for the disk",
  "flag.importDatabase": "The database the file goes into. The one the service was made with when not given",
  "flag.emptyFirst": "Empty the database first, once the safety copy is taken",
  "flag.importVolume": "The volume the files go into. Needed when the service has several",
  "flag.importFolder": "The folder inside the volume. Its root when not given",
  "flag.stripTopFolder": "Leave out the one folder the archive wraps everything in",
  "flag.noSafetyBackup": "Take no safety copy of the volume first",
  "flag.provider": "Read the file from this storage provider, by its name, instead of this machine",
  "flag.confirmImport": "The exact name of the database or the volume, to confirm",
  "flag.severity": "Only this severity and worse: critical, high, medium, low or unknown",
  "flag.fixable": "Only what a newer version fixes",
  "flag.package": "A package to update. Repeat it, or separate names with commas",
  "flag.vulnerable": "Every package with a known vulnerability and an update",
  "flag.allUpdates": "Every package with an update",
  "flag.latest": "Go past what the project allows, to the newest version. Its code may need changes",
  "flag.allowBrokenPatches":
    "Keep an update after which patches of the project's own no longer apply. They are then to be made again",
  "flag.depsFolder": "The project's folder in the workspace, when several have something to update",
  "flag.manager": "The project's package manager, for the same reason: composer, npm, pnpm or yarn",
  "flag.gitFolder": "The repository's folder in the workspace. The workspace itself when not given",
  "flag.newKey": "Replace the box's key with a new one",
  "flag.deleteCredential": "Delete the key, or the token",
  "flag.username": "The user name that goes with the token, when the host is not a known one",
  "flag.cloneBranch": "The branch to clone. The repository's default one when not given",
  "flag.replace": "Replace files already in the workspace that the repository has too",
  "flag.createBranch": "Make the branch, from the commit checked out now",
  "flag.message": "The commit's message. Repeat it for several paragraphs",
  "flag.allChanges": "Commit every change",
  "flag.commitFile": "Commit this file, or everything in this folder. Repeat it for several",
  "flag.author": "Who signs the commit, as 'Ada Lovelace <ada@example.com>'",
  "flag.pushTo": "The repository's branch to send to. The one of the same name when not given",
  "flag.addExtension": "Add this extension or tool. Repeat it, or separate names with commas",
  "flag.removeExtension": "Remove this extension or tool",
  "flag.phpMemory": "The memory one PHP request may use, in MB",
  "flag.phpUpload": "The largest file PHP accepts, in MB",
  "flag.phpTime": "How long one PHP request may take, in seconds",
  "flag.documentRoot": "The folder nginx serves, in the workspace",
  "flag.boxCommand": "The process's command, or the hook itself",
  "flag.directory": "The folder the process starts in, in the workspace",
  "flag.hookFile": "A file on this machine holding the hook",
  "flag.tokenExpires": "How long the token works, such as 12h or 7d. 7 days when not given",
  "flag.deployBox": "Deploy the box once this is saved",

  "col.advisory": "ADVISORY",
  "col.allowed": "ALLOWED",
  "col.author": "AUTHOR",
  "col.change": "CHANGE",
  "col.command": "COMMAND",
  "col.current": "CURRENT",
  "col.default": "DEFAULT",
  "col.extensions": "EXTENSIONS",
  "col.file": "FILE",
  "col.fixedIn": "FIXED IN",
  "col.installed": "INSTALLED",
  "col.latest": "LATEST",
  "col.limit": "LIMIT",
  "col.module": "MODULE",
  "col.now": "NOW",
  "col.package": "PACKAGE",
  "col.restarts": "RESTARTS",
  "col.severity": "SEVERITY",
  "col.since": "SINCE",
  "col.subject": "SUBJECT",
  "col.title": "TITLE",
  "col.versions": "VERSIONS",
  "col.volume": "VOLUME",

  "field.access": "Access",
  "field.branch": "Branch",
  "field.buildHook": "Build hook",
  "field.databases": "Databases",
  "field.disk": "Disk",
  "field.folder": "Folder",
  "field.lastBuild": "Last build",
  "field.modules": "Modules",
  "field.presets": "Starting points",
  "field.processes": "Processes",
  "field.repository": "Repository",
  "field.startHook": "Start hook",
  "field.workspace": "Workspace",

  "severity.critical": "critical",
  "severity.high": "high",
  "severity.medium": "medium",
  "severity.low": "low",
  "severity.unknown": "unknown",

  simulated: "Made up: this panel runs without Docker.",
  "work.queued": "{work}: queued as action {action} ({status}).",
  "person.needed": "This takes a person signed in to {panel}, never an API key.",
  "hint.sessionRequired":
    "Sign in with opsifier login --web, approved in a browser, then run this again. With opsifier api, add --person.",
  "hint.notABox":
    "opsifier create <project>/<service> --box <preset> makes a box, and opsifier box available lists the presets.",
  "hint.olderPanel":
    "This panel is at version {panel} and this command line at {cli}, so it may not have this yet. Otherwise, it does not exist or this key cannot reach it.",
  "hint.unknownField":
    "This panel is at version {panel} and this command line at {cli}, so it does not know this option yet. Nothing was done.",
  "usage.flagNotHere": "{form} takes no --{flag}.",
  "usage.unknownForm":
    '"{value}" is neither a service, as project/service, nor something opsifier {command} does: {forms}.',

  "create.box": "Created {target}, a box.",
  "create.boxDatabase":
    "Created {database}, its {engine} database, starting now. The box has its address and credentials in its variables.",
  "create.nextBox":
    "Next: opsifier box {target} shows what it contains, opsifier deploy {target} --wait starts it.",
  "usage.withDatabaseAlone": "--with-database goes with --box. For a database alone, use --database.",
  "usage.databaseNameAlone": "--database-name goes with --with-database.",
  "usage.expiresExisting":
    "{project} is already there: opsifier expiry set {project} <7d | date> gives it a date.",

  "duplicate.queued": "{project}: copy of {source} queued as action {action} ({status}).",
  "duplicate.olderPanel":
    "This panel runs {panel}, and may copy only what is on its own server. Look for these in the copy: {services}.",
  "expiry.none": "{project} stays until someone deletes it.",
  "expiry.keepsVolumes":
    "{project} is removed on {date}, with its services. Their volumes and backups are kept.",
  "expiry.withVolumes":
    "{project} is removed on {date}, with its services and their volumes. Backups are kept.",
  "expiry.removing": "That date has passed: its services are being removed.",
  "expiry.blocked": "The removal is blocked, and tried again every minute: {reason}",
  "confirm.expiry":
    "On {date}, this removes project {project} and its services ({count}). Their volumes and backups are kept. Run it again with --yes to confirm.",
  "confirm.expiryVolumes":
    "On {date}, this removes project {project}, its services ({count}) and their volumes: their data can then only come back from a backup. Run it again with --yes to confirm.",
  "usage.expiry":
    'Not a date to remove a project on: "{value}". Use a duration such as 12h, 7d or 2w, or a date with its time, such as 2026-12-31T18:00.',
  "usage.deleteVolumesAlone": "--delete-volumes goes with --expires.",
  "usage.volumesBothWays": "Give --delete-volumes or --keep-volumes, not both.",

  "capacity.on":
    "Past one of these limits, no ephemeral project is created or deployed. Permanent ones always are.",
  "capacity.off": "Ephemeral projects are never held back, however busy the server is.",
  "capacity.open": "They are not held back now.",
  "capacity.held": "They are held back now: {reason}",
  "usage.capacityNothing": "Say which limit changes, in percent: --memory, --cpu or --disk.",

  "import.takesSql":
    "{target} takes a SQL file, as it is or compressed with gzip, up to {size}: opsifier import sql {target} <file>",
  "import.takesFiles":
    "{target} takes a zip, tar, 7z or rar archive, up to {size}, into a volume: opsifier import files {target} <archive>",
  "import.takesNothing": "{target} takes no import: it is no database that reads SQL, and it has no volume.",
  "import.noSql": "{target} is not a database that reads SQL files.",
  "import.noVolume": "{target} is deployed with no volume to put files in.",
  "import.unknownVolume": "{target} has no volume {name}. It has {names}.",
  "import.unknownProvider": "No storage provider is called {name}. There is {names}.",
  "import.confirmName": "--confirm takes the exact name: {name}.",
  "import.notAFile": "this is not a file",
  "import.empty": "{file} is empty.",
  "import.tooLarge":
    "{file} is {size}, more than the {max} that can be sent. Put it at a storage provider, then name that one with --provider.",
  "import.sending": "Sending {file} ({size}) to {target}…",
  "import.queued": "{target}: import of {file} queued as action {action} ({status}).",
  "usage.importDatabase": "Name the database with --database.",
  "usage.importVolume": "This service has several volumes: name one of {names} with --volume.",
  "usage.sameProviders": "Several storage providers are called {name}. Give the id of one instead: {ids}.",
  "usage.archive": 'Not an archive the panel can unpack: "{file}". Use zip, tar, tar.gz, 7z or rar.',
  "confirm.importSql":
    "This runs {file} on database {name} of {target}, with the server's administrator account. A safety copy is taken first. Run it again with --confirm {name} to confirm.",
  "confirm.importSqlEmpty":
    "This empties database {name} of {target}, then runs {file} on it with the server's administrator account. A safety copy is taken first. Run it again with --confirm {name} to confirm.",
  "confirm.importFiles":
    "This unpacks {file} into {place} of {target}, replacing files of the same name. A safety copy of the volume is taken first. Run it again with --confirm {name} to confirm.",
  "confirm.importFilesNoBackup":
    "This unpacks {file} into {place} of {target}, replacing files of the same name, with no safety copy first. Run it again with --confirm {name} to confirm.",

  "scan.heading": "{target}: {image}, scanned on {date}",
  "scan.counts":
    "Known vulnerabilities: {total}, of which {fixable} have a fix. Critical {critical}, high {high}, medium {medium}, low {low}, unknown {unknown}.",
  "scan.endOfLife": "{os} gets no more security updates from its publisher: move to a newer base image.",
  "scan.imageChanged": "The service has run another image since: opsifier scan run scans that one.",
  "scan.clean": "No known vulnerability.",
  "scan.noneMatch": "None of them matches.",
  "scan.more": "{count} more: --limit {limit} shows them all.",
  "scan.none": "{target} has not been scanned yet: opsifier scan run {target}",
  "scan.not_deployed": "{target} runs no image yet: deploy it first.",
  "scan.not_supported": "{target} can't be scanned: only apps and databases can for now.",
  "usage.severity": 'Not a severity: "{value}". Use one of {severities}.',

  "deps.checkedAt": "{target}: packages checked on {date}",
  "deps.notChecked":
    "{target}: its packages have not been checked yet. opsifier deps check {target} does it.",
  "deps.noProject": "No Composer, npm, pnpm or Yarn project was found in the workspace.",
  "deps.project": "{place}, packages asked for by name: {count}",
  "deps.projectsOmitted": "Other projects found and not checked: {count}.",
  "deps.omitted": "Entries not listed: {count}.",
  "deps.upToDate": "Nothing newer, and no known vulnerability.",
  "deps.advisories": "vulnerable ({severity}, {count})",
  "deps.deprecated": "abandoned",
  "deps.replacedBy": "abandoned, replaced by {name}",
  "deps.indirect": "brought in by another package",
  "deps.development": "development only",
  "deps.noAdvisories": "Known vulnerabilities could not be asked for: {reason}",
  "deps.problem.tool_missing":
    "The box does not have this package manager, so nothing was checked. Add it with opsifier box set. {detail}",
  "deps.problem.unsupported": "This project can't be checked: {detail}",
  "deps.problem.not_installed":
    "The packages are not installed, so they were only compared in part. Install them, then check again. {detail}",
  "deps.problem.failed": "The package manager failed: {detail}",
  "deps.node":
    "It asks for Node.js {wanted}, and this box has {current}, so its package manager can refuse to update it.",
  "deps.node.deploy": "Deploying the box again gives it {available}: opsifier deploy {target} --wait",
  "deps.node.choose": "Give the box Node.js {line}: opsifier box set {target} node={line} --deploy --wait",
  "deps.node.none": "This panel has no version that suits it yet.",
  "deps.unknownProject": "No such project in the workspace. The last check found {places}.",
  "deps.unknownPackage":
    "Not in the last check: {names}. It only lists packages with something to say, and opsifier deps check runs it again.",
  "deps.exactUsage": "Use each package once, with an exact version such as name@1.2.3 and without --latest.",
  "deps.nothingToUpdate": "Nothing to update.",
  "deps.noUpdate": "{name} {current} has no newer version.",
  "deps.noLatest": "{name} {current} has no version past what its project allows. Leave --latest out.",
  "deps.notAllowed":
    "{name} {current} is the newest version its project allows. --latest takes it to {latest}, which may need changes to the code.",
  "deps.tooMany": "Updating the first {count}. Run it again for the other {rest}.",
  "deps.updated": "Updated: {count} of {total}.",
  "deps.stayed": "{name} stays at {version}.",
  "deps.stayedWhy": "{name} stays at {version}: {reason}",
  "deps.lostPatches":
    "these patches no longer apply to the version it would get, so the changes they make would be lost: {patches}",
  "deps.refusedPatches":
    "With --allow-broken-patches, a package refused over a patch is updated all the same. The patch is then to be made again, or removed.",
  "deps.withoutPatches":
    "{name} is at {version} without what these patches change in it: {patches}. Make them again for that version, or remove those it doesn't need.",
  "deps.leftHeld":
    "Still vulnerable, as the project does not allow a newer version: {names}. --latest goes past that, which may need changes to the code.",
  "deps.leftStuck": "Still vulnerable, with no newer version to move to: {names}.",
  "deps.nextCommit":
    "The new versions are in the workspace only. Check that the project still works, then commit them: opsifier git {target}",
  "usage.depsChoice": "Say what to update: --package <name>, --vulnerable or --all.",
  "usage.depsProject":
    "Several projects have something to update: {places}. Choose with --folder or --manager.",
  "usage.manager": 'Not a package manager this knows: "{value}". Use one of {managers}.',

  "git.notLinked": "none, opsifier git link <address> gives the box one",
  "git.noKey": "no SSH key yet, opsifier git key makes one",
  "git.hasKey": "SSH key {fingerprint}",
  "git.noToken": "no access token: enough to read a public repository, not to push to one",
  "git.hasToken": "access token of {username}, saved on {date}",
  "git.detached": "none, commit {commit} is checked out",
  "git.branchAlone": "{branch}, which the repository does not have",
  "git.branch": "{branch}, {ahead} ahead of the repository's {follows} and {behind} behind it",
  "git.branchLevel": "{branch}, level with the repository's {follows}",
  "git.unfinished": "A {operation} was started in the console: finish it or give it up there first.",
  "git.otherOrigin": "This copy comes from {origin}, not from the linked repository.",
  "git.unreadable": "Git can't read {folder}: {detail}",
  "git.noRepository": "No repository in {folder} yet.",
  "git.notCloned": "No repository in {folder} yet: opsifier git clone {target} brings it in.",
  "git.nextStartHook":
    "This box has a start hook, which ran before these files were there: opsifier restart {target} --wait runs it on them.",
  "git.noChanges": "Nothing to commit.",
  "git.changes": "Changes to commit: {count}",
  "git.moreChanges": "Not listed: {count}.",
  "git.commits": "Commits to push: {count}",
  "git.kind.added": "added",
  "git.kind.modified": "modified",
  "git.kind.deleted": "deleted",
  "git.kind.conflicted": "in conflict",
  "git.kind.submodule": "submodule",
  "git.kind.nested": "repository inside",
  "git.linked": "{target} now works with {url}.",
  "git.nextKey": "Next: opsifier git key {target} makes the key to add to the repository.",
  "git.nextToken": "Next, unless the repository is public: opsifier git token {target} saves what opens it.",
  "git.unlinked": "{target} is linked to no repository any more. Its files stay in the workspace.",
  "git.linkFirst": "{target} is linked to no repository: opsifier git link {target} <address>",
  "git.takesKey": "{url} opens with an SSH key, not with a token: opsifier git key {target}",
  "git.takesToken": "{url} opens with an access token, not with a key: opsifier git token {target}",
  "git.keyHint": "Add this key to {url}, with write access so that the box can push.",
  "git.keyHintRead": "Add this key to {url}, so that the box can read it.",
  "git.bitbucketKey":
    "On Bitbucket Cloud an access key only reads. To push, link the box to the repository's https:// address, then opsifier git token {target}. Its SSH addresses start with git@ssh.bitbucket.org: since December 2026.",
  "git.keyDeleted": "The key of {target} is deleted. Take it off the repository too.",
  "git.tokenPrompt": "Access token for {url}: ",
  "git.tokenSaved": "{target} now reaches its repository with the token of {username}.",
  "git.tokenDeleted":
    "The token of {target} is deleted from the panel. It works until revoked where it was made.",
  "git.nextTest": "Try it: opsifier git test {target}",
  "git.canWrite": "The box can read the repository and push to it.",
  "git.readOnly": "The box can read the repository, and can't push to it: {reason}",
  "git.cannotRead": "The box can't read the repository: {reason}",
  "git.remoteBranches": "Default branch: {main}. Branches: {branches}",
  "git.binary": "{path} is a binary file, {kind}.",
  "git.truncated": "[…] The rest is left out.",
  "git.leftOut": "Left out, to sort out in the console first: {files}",
  "git.moreToCommit": "This box has {count} more changes, too many to list: they stay for another commit.",
  "git.nothingToCommit": "Nothing to commit.",
  "git.unchanged": "Nothing to commit in {files}.",
  "git.needsBranch": "No branch is checked out: opsifier git branch <name> switches to one.",
  "git.noCommit": "There is no commit yet.",
  "git.pullFirst": "{branch} has {count} commits this box does not: run opsifier git pull first.",
  "git.nothingToPush": "Nothing to push: {branch} has every commit already.",
  "confirm.gitPush":
    "This sends the box's new commits ({count}, the last one {commit}) to branch {branch} of {url}. Run it again with --yes to confirm.",
  "confirm.gitPushBranch":
    "This puts branch {branch} of {url} at commit {commit}. Run it again with --yes to confirm.",
  "confirm.gitReplace":
    "This replaces files already in the workspace of {target} that the repository has too. Run it again with --yes to confirm.",
  "confirm.gitUnlink":
    "This makes the panel forget the repository of {target}, with its key and its token. Files stay in the workspace. Run it again with --yes to confirm.",
  "confirm.gitNewKey":
    "The box's present key stops opening the repository, until the new one is added there. Run it again with --yes to confirm.",
  "confirm.gitDeleteKey":
    "The box no longer opens its repository once its key is deleted. Run it again with --yes to confirm.",
  "confirm.gitDeleteToken":
    "{target} no longer opens its repository once its token is deleted. Run it again with --yes to confirm.",
  "usage.gitSecret":
    "The address holds a password or a token. Leave it out: opsifier git token asks for it without showing it.",
  "usage.gitUsername": "Name the user the token of {url} belongs to, with --username.",
  "usage.gitToken": "No token was given.",
  "usage.keyBothWays": "Give --new or --delete, not both.",
  "usage.gitFiles": "Say what to commit: --all, or --file <path> for each file or folder.",
  "usage.gitMessage": "Give the commit its message with -m.",
  "usage.gitAuthor":
    "Git knows no name and address in this box: give them with --author 'Ada Lovelace <ada@example.com>'.",
  "usage.gitAuthorForm": "Write the author as 'Ada Lovelace <ada@example.com>', not \"{value}\".",

  "box.heading": "{target}: box, {preset}",
  "box.noPreset": "with no starting point",
  "box.serves": "serves {folder}",
  "box.limits": "{memory} MB of memory, files up to {upload} MB, {time} s a request",
  "box.noHook": "none",
  "box.hookLines": "lines: {count}",
  "box.pending": "At the next deployment:",
  "box.change.security": "security update",
  "box.change.upgrade": "upgrade",
  "box.change.modules": "modules",
  "box.change.configuration": "configuration",
  "box.issues": "To put right before it can be built:",
  "box.not_deployed": "{target} is not deployed yet: opsifier deploy {target} --wait",
  "box.not_running": "{target} is not running, and this happens inside it: opsifier start {target}",
  "box.saved": "{target}: saved. It now has:",
  "box.takenAway": "Taken off the list, as the new version has them built in or cannot take them: {names}.",
  "box.presetApplied": "{target}: set up as {preset}.",
  "box.noProcesses": "{target} has no process: opsifier box process set {target} <name> --command <command>",
  "box.notReachable": "{target} does not answer, so this is only what is saved.",
  "box.systemProcess": "run by the box itself",
  "box.unknownProcess": "No process is called {name}. The box has {names}.",
  "box.processSaved": "{target}: process {name} saved.",
  "box.processRemoved": "{target}: process {name} removed.",
  "box.processOn": "{target}: process {name} turned on.",
  "box.processOff": "{target}: process {name} turned off.",
  "box.processRestart": "{target}: restart of {name} queued as action {action} ({status}).",
  "box.hookSaved": "{target}: {hook} hook saved.",
  "box.hookRemoved": "{target}: {hook} hook removed.",
  "process.running": "running",
  "process.restarting": "restarting",
  "process.stopped": "stopped",
  "process.disabled": "off",
  "process.unknown": "unknown",
  "editor.off": "{target}: editor off. opsifier box editor token {target} turns it on with a token.",
  "editor.no_token":
    "{target}: editor on, and nobody can enter yet. opsifier box editor token {target} issues a token.",
  "editor.expired":
    "{target}: the editor's token expired on {date}. opsifier box editor token {target} issues a new one.",
  "editor.open": "{target}: the editor opens with its token, until {date}.",
  "usage.boxPreset": 'Not a starting point: "{value}". Use one of {presets}.',
  "usage.boxNothing": "Say what changes, such as php=8.4, python=off, --add redis or --memory 512.",
  "usage.boxModule":
    'Not a module\'s setting: "{value}". Write php=8.4, node=on or python=off. Modules: {modules}. nginx is on or off.',
  "usage.boxExtension":
    'No module known here has "{value}": opsifier box available lists what they have. An extension newer than this command line is written with its module, as php:{value}.',
  "usage.boxModuleOff": "{value} needs {module}, which this box does not have: add {module}=on.",
  "usage.processCommand": "{name} is a new process: give it its --command.",
  "usage.hook": 'Not a hook: "{value}". A box has build and start.',
  "usage.tokenLifetime":
    'Not how long a token can work: "{value}". Use hours, days or weeks, such as 12h or 7d.',
  "confirm.boxPreset":
    "This replaces the modules, processes and hooks of {target} with those of {preset}. Files in the workspace stay. Run it again with --yes to confirm.",
  "confirm.removeProcess": "This removes process {name} from {target}. Run it again with --yes to confirm.",
  "confirm.removeHook": "This removes the {hook} hook of {target}. Run it again with --yes to confirm.",
  "confirm.editorToken":
    "This prints a token that opens the editor of {target}, and ends the one before it. Run it again with --yes to confirm.",
} as const;

export const workspaceFr: Record<keyof typeof workspaceEn, string> = {
  "cmd.duplicate": "Dupliquer un projet : ses services, leurs réglages et leurs données",
  "cmd.expiry": "Afficher, fixer ou retirer la date de suppression d'un projet",
  "cmd.capacity":
    "Afficher ou régler la charge du serveur au-delà de laquelle les projets éphémères sont bloqués. Demande login --web",
  "cmd.box": "Afficher une box, ou changer ses modules, ses processus, ses hooks et son IDE",
  "cmd.deps": "Lister les paquets des projets d'une box, les vérifier ou les mettre à jour",
  "cmd.git": "Travailler avec le dépôt Git d'une box : lier, cloner, faire un commit, récupérer, pousser",
  "cmd.import": "Charger un fichier SQL dans une base, ou une archive dans un volume",
  "cmd.scan": "Afficher les failles connues de l'image d'un service, ou l'analyser maintenant",

  "flag.person": "Faire l'appel en tant que personne connectée avec login --web, et non avec la clé API",
  "flag.box":
    "Une box où travailler, réglée comme static-site, node-service, php-site, drupal, python-service, ruby-service, ou empty (vide)",
  "flag.withDatabase": "Avec --box : créer aussi sa base de données, mariadb, mysql ou postgres",
  "flag.databaseName": "Avec --with-database : le nom du service de base de données. <service>-db par défaut",
  "flag.detachWork": "Le lancer et rendre la main, sans attendre la fin",
  "flag.expires":
    "Laisser le panneau supprimer le projet de lui-même : dans 12h, 7d ou 2w, ou à une date comme 2026-12-31T18:00",
  "flag.deleteVolumes": "Supprimer aussi les volumes quand le projet part. Réservé aux administrateurs",
  "flag.keepVolumes": "Garder les volumes quand le projet part",
  "flag.noData": "Copier les réglages seuls : les bases et les volumes de la copie démarrent vides",
  "flag.noDeploy": "Faire la copie sans la déployer",
  "flag.capacityNode": "Le serveur de ces limites : un nœud, ou celui du panneau par défaut",
  "flag.memoryLimit": "La part de la mémoire du serveur au-delà de laquelle ils sont bloqués, en pourcentage",
  "flag.cpuLimit": "La même chose pour le processeur",
  "flag.diskLimit": "La même chose pour le disque",
  "flag.importDatabase": "La base où va le fichier. Par défaut, celle avec laquelle le service a été créé",
  "flag.emptyFirst": "Vider d'abord la base, une fois la copie de sécurité prise",
  "flag.importVolume": "Le volume où vont les fichiers. Nécessaire quand le service en a plusieurs",
  "flag.importFolder": "Le dossier dans le volume. Sa racine par défaut",
  "flag.stripTopFolder": "Laisser de côté le dossier unique dans lequel l'archive range tout",
  "flag.noSafetyBackup": "Ne pas prendre d'abord une copie de sécurité du volume",
  "flag.provider": "Lire le fichier dans ce stockage, indiqué par son nom, au lieu de cette machine",
  "flag.confirmImport": "Le nom exact de la base ou du volume, pour confirmer",
  "flag.severity": "Seulement cette gravité et au-dessus : critical, high, medium, low ou unknown",
  "flag.fixable": "Seulement ce qu'une version plus récente corrige",
  "flag.package": "Un paquet à mettre à jour. À répéter, ou séparer les noms par des virgules",
  "flag.vulnerable": "Tous les paquets qui ont une faille connue et une mise à jour",
  "flag.allUpdates": "Tous les paquets qui ont une mise à jour",
  "flag.latest":
    "Aller au-delà de ce que le projet autorise, à la dernière version. Son code peut demander des changements",
  "flag.allowBrokenPatches":
    "Garder une mise à jour après laquelle des correctifs du projet ne s'appliquent plus. Ils sont alors à refaire",
  "flag.depsFolder": "Le dossier du projet dans l'espace de travail, quand plusieurs ont des mises à jour",
  "flag.manager": "Le gestionnaire de paquets du projet, pour la même raison : composer, npm, pnpm ou yarn",
  "flag.gitFolder": "Le dossier du dépôt dans l'espace de travail. L'espace de travail lui-même par défaut",
  "flag.newKey": "Remplacer la clé de la box par une nouvelle",
  "flag.deleteCredential": "Supprimer la clé, ou le jeton",
  "flag.username": "Le nom d'utilisateur qui va avec le jeton, quand l'hébergeur n'est pas reconnu",
  "flag.cloneBranch": "La branche à cloner. Par défaut, la branche principale du dépôt",
  "flag.replace": "Remplacer les fichiers déjà dans l'espace de travail que le dépôt contient aussi",
  "flag.createBranch": "Créer la branche, à partir du commit actuel",
  "flag.message": "Le message du commit. À répéter pour plusieurs paragraphes",
  "flag.allChanges": "Mettre tous les changements dans le commit",
  "flag.commitFile": "Mettre dans le commit ce fichier, ou tout ce dossier. À répéter si besoin",
  "flag.author": "Qui signe le commit, sous la forme 'Ada Lovelace <ada@example.com>'",
  "flag.pushTo": "La branche du dépôt qui reçoit les commits. Par défaut, celle du même nom",
  "flag.addExtension":
    "Ajouter cette extension ou cet outil. À répéter, ou séparer les noms par des virgules",
  "flag.removeExtension": "Retirer cette extension ou cet outil",
  "flag.phpMemory": "La mémoire qu'une requête PHP peut utiliser, en Mo",
  "flag.phpUpload": "Le plus gros fichier que PHP accepte, en Mo",
  "flag.phpTime": "La durée maximale d'une requête PHP, en secondes",
  "flag.documentRoot": "Le dossier que sert nginx, dans l'espace de travail",
  "flag.boxCommand": "La commande du processus, ou le hook lui-même",
  "flag.directory": "Le dossier où démarre le processus, dans l'espace de travail",
  "flag.hookFile": "Un fichier de cette machine qui contient le hook",
  "flag.tokenExpires": "La durée de validité du jeton, comme 12h ou 7d. 7 jours par défaut",
  "flag.deployBox": "Déployer la box une fois l'enregistrement fait",

  "col.advisory": "AVIS",
  "col.allowed": "AUTORISÉE",
  "col.author": "AUTEUR",
  "col.change": "CHANGEMENT",
  "col.command": "COMMANDE",
  "col.current": "ACTUELLE",
  "col.default": "PAR DÉFAUT",
  "col.extensions": "EXTENSIONS",
  "col.file": "FICHIER",
  "col.fixedIn": "CORRIGÉE EN",
  "col.installed": "INSTALLÉE",
  "col.latest": "DERNIÈRE",
  "col.limit": "LIMITE",
  "col.module": "MODULE",
  "col.now": "ACTUELLEMENT",
  "col.package": "PAQUET",
  "col.restarts": "REDÉMARRAGES",
  "col.severity": "GRAVITÉ",
  "col.since": "DEPUIS",
  "col.subject": "SUJET",
  "col.title": "TITRE",
  "col.versions": "VERSIONS",
  "col.volume": "VOLUME",

  "field.access": "Accès",
  "field.branch": "Branche",
  "field.buildHook": "Hook de build",
  "field.databases": "Bases de données",
  "field.disk": "Disque",
  "field.folder": "Dossier",
  "field.lastBuild": "Dernier build",
  "field.modules": "Modules",
  "field.presets": "Points de départ",
  "field.processes": "Processus",
  "field.repository": "Dépôt",
  "field.startHook": "Hook de démarrage",
  "field.workspace": "Espace de travail",

  "severity.critical": "critique",
  "severity.high": "élevée",
  "severity.medium": "moyenne",
  "severity.low": "faible",
  "severity.unknown": "inconnue",

  simulated: "Données inventées : ce panneau fonctionne sans Docker.",
  "work.queued": "{work} : en file, action {action} ({status}).",
  "person.needed": "Cela demande une personne connectée à {panel}, jamais une clé API.",
  "hint.sessionRequired":
    "Connectez-vous avec opsifier login --web, approuvé dans un navigateur, puis relancez. Avec opsifier api, ajoutez --person.",
  "hint.notABox":
    "opsifier create <projet>/<service> --box <preset> crée une box, et opsifier box available liste les presets.",
  "hint.olderPanel":
    "Ce panneau est en version {panel} et cette ligne de commande en {cli} : il n'a peut-être pas encore cette fonction. Sinon, cela n'existe pas, ou cette clé n'y a pas accès.",
  "hint.unknownField":
    "Ce panneau est en version {panel} et cette ligne de commande en {cli} : il ne connaît pas encore cette option. Rien n'a été fait.",
  "usage.flagNotHere": "{form} ne prend pas --{flag}.",
  "usage.unknownForm":
    "« {value} » n'est ni un service, sous la forme projet/service, ni une action d'opsifier {command} : {forms}.",

  "create.box": "Box {target} créée.",
  "create.boxDatabase":
    "Sa base de données {engine}, {database}, démarre. La box a son adresse et ses identifiants dans ses variables.",
  "create.nextBox":
    "Ensuite : opsifier box {target} affiche son contenu, opsifier deploy {target} --wait la démarre.",
  "usage.withDatabaseAlone":
    "--with-database va avec --box. Pour une base de données seule, utilisez --database.",
  "usage.databaseNameAlone": "--database-name va avec --with-database.",
  "usage.expiresExisting":
    "{project} existe déjà : opsifier expiry set {project} <7d | date> lui donne une date.",

  "duplicate.queued": "{project} : copie de {source} en file, action {action} ({status}).",
  "duplicate.olderPanel":
    "Ce panneau est en {panel} et ne copie peut-être que ce qui est sur son propre serveur. Cherchez ceux-ci dans la copie : {services}.",
  "expiry.none": "{project} reste jusqu'à ce que quelqu'un le supprime.",
  "expiry.keepsVolumes":
    "Suppression de {project} le {date}, avec ses services. Leurs volumes et les sauvegardes restent.",
  "expiry.withVolumes":
    "Suppression de {project} le {date}, avec ses services et leurs volumes. Les sauvegardes restent.",
  "expiry.removing": "Cette date est passée : ses services sont en cours de suppression.",
  "expiry.blocked": "La suppression est bloquée, et retentée chaque minute : {reason}",
  "confirm.expiry":
    "Le {date}, cela supprime le projet {project} et ses services ({count}). Leurs volumes et les sauvegardes restent. Relancez avec --yes pour confirmer.",
  "confirm.expiryVolumes":
    "Le {date}, cela supprime le projet {project}, ses services ({count}) et leurs volumes : leurs données ne pourront alors revenir que d'une sauvegarde. Relancez avec --yes pour confirmer.",
  "usage.expiry":
    "Date de suppression invalide : « {value} ». Utilisez une durée comme 12h, 7d ou 2w, ou une date avec son heure, comme 2026-12-31T18:00.",
  "usage.deleteVolumesAlone": "--delete-volumes va avec --expires.",
  "usage.volumesBothWays": "Indiquez --delete-volumes ou --keep-volumes, pas les deux.",

  "capacity.on":
    "Au-delà d'une de ces limites, aucun projet éphémère n'est créé ni déployé. Les projets permanents le sont toujours.",
  "capacity.off": "Les projets éphémères ne sont jamais bloqués, quelle que soit la charge du serveur.",
  "capacity.open": "Ils ne sont pas bloqués en ce moment.",
  "capacity.held": "Ils sont bloqués en ce moment : {reason}",
  "usage.capacityNothing": "Dites quelle limite change, en pourcentage : --memory, --cpu ou --disk.",

  "import.takesSql":
    "{target} prend un fichier SQL, tel quel ou compressé avec gzip, jusqu'à {size} : opsifier import sql {target} <fichier>",
  "import.takesFiles":
    "{target} prend une archive zip, tar, 7z ou rar, jusqu'à {size}, dans un volume : opsifier import files {target} <archive>",
  "import.takesNothing":
    "{target} ne prend aucun import : ce n'est pas une base qui lit le SQL, et il n'a pas de volume.",
  "import.noSql": "{target} n'est pas une base de données qui lit des fichiers SQL.",
  "import.noVolume": "{target} n'est déployé avec aucun volume où mettre des fichiers.",
  "import.unknownVolume": "{target} n'a pas de volume {name}. Il a {names}.",
  "import.unknownProvider": "Aucun stockage ne s'appelle {name}. Il y a {names}.",
  "import.confirmName": "--confirm prend le nom exact : {name}.",
  "import.notAFile": "ce n'est pas un fichier",
  "import.empty": "{file} est vide.",
  "import.tooLarge":
    "{file} fait {size}, plus que les {max} qui peuvent être envoyés. Déposez-le dans un stockage, puis nommez ce stockage avec --provider.",
  "import.sending": "Envoi de {file} ({size}) à {target}…",
  "import.queued": "{target} : import de {file} en file, action {action} ({status}).",
  "usage.importDatabase": "Nommez la base avec --database.",
  "usage.importVolume": "Ce service a plusieurs volumes : indiquez l'un de {names} avec --volume.",
  "usage.sameProviders":
    "Plusieurs stockages s'appellent {name}. Indiquez plutôt l'identifiant de l'un d'eux : {ids}.",
  "usage.archive":
    "Archive que le panneau ne sait pas décompresser : « {file} ». Utilisez zip, tar, tar.gz, 7z ou rar.",
  "confirm.importSql":
    "Cela exécute {file} dans la base {name} de {target}, avec le compte administrateur du serveur. Une copie de sécurité est prise d'abord. Relancez avec --confirm {name} pour confirmer.",
  "confirm.importSqlEmpty":
    "Cela vide la base {name} de {target}, puis y exécute {file} avec le compte administrateur du serveur. Une copie de sécurité est prise d'abord. Relancez avec --confirm {name} pour confirmer.",
  "confirm.importFiles":
    "Cela décompresse {file} dans {place} de {target}, en remplaçant les fichiers du même nom. Une copie de sécurité du volume est prise d'abord. Relancez avec --confirm {name} pour confirmer.",
  "confirm.importFilesNoBackup":
    "Cela décompresse {file} dans {place} de {target}, en remplaçant les fichiers du même nom, sans copie de sécurité. Relancez avec --confirm {name} pour confirmer.",

  "scan.heading": "{target} : {image}, analysée le {date}",
  "scan.counts":
    "Failles connues : {total}, dont {fixable} ont un correctif. Critiques {critical}, élevées {high}, moyennes {medium}, faibles {low}, inconnues {unknown}.",
  "scan.endOfLife":
    "{os} ne reçoit plus de mises à jour de sécurité de son éditeur : passez à une image de base plus récente.",
  "scan.imageChanged": "Le service tourne depuis avec une autre image : opsifier scan run analyse celle-ci.",
  "scan.clean": "Aucune faille connue.",
  "scan.noneMatch": "Aucune ne correspond.",
  "scan.more": "{count} de plus : --limit {limit} les affiche toutes.",
  "scan.none": "{target} n'a pas encore été analysé : opsifier scan run {target}",
  "scan.not_deployed": "{target} ne fait tourner aucune image pour l'instant : déployez-le d'abord.",
  "scan.not_supported":
    "{target} ne peut pas être analysé : seules les applications et les bases de données le peuvent pour l'instant.",
  "usage.severity": "Gravité inconnue : « {value} ». Utilisez {severities}.",

  "deps.checkedAt": "{target} : paquets vérifiés le {date}",
  "deps.notChecked":
    "{target} : ses paquets n'ont pas encore été vérifiés. opsifier deps check {target} le fait.",
  "deps.noProject": "Aucun projet Composer, npm, pnpm ou Yarn dans l'espace de travail.",
  "deps.project": "{place}, paquets demandés par leur nom : {count}",
  "deps.projectsOmitted": "Autres projets trouvés et non vérifiés : {count}.",
  "deps.omitted": "Entrées non listées : {count}.",
  "deps.upToDate": "Rien de plus récent, et aucune faille connue.",
  "deps.advisories": "vulnérable ({severity}, {count})",
  "deps.deprecated": "abandonné",
  "deps.replacedBy": "abandonné, remplacé par {name}",
  "deps.indirect": "amené par un autre paquet",
  "deps.development": "développement seulement",
  "deps.noAdvisories": "Les failles connues n'ont pas pu être demandées : {reason}",
  "deps.problem.tool_missing":
    "La box n'a pas ce gestionnaire de paquets, donc rien n'a été vérifié. Ajoutez-le avec opsifier box set. {detail}",
  "deps.problem.unsupported": "Ce projet ne peut pas être vérifié : {detail}",
  "deps.problem.not_installed":
    "Les paquets ne sont pas installés, ils n'ont donc été comparés qu'en partie. Installez-les, puis vérifiez à nouveau. {detail}",
  "deps.problem.failed": "Le gestionnaire de paquets a échoué : {detail}",
  "deps.node":
    "Il demande Node.js {wanted}, et cette box a {current} : son gestionnaire de paquets peut refuser de le mettre à jour.",
  "deps.node.deploy": "Déployer à nouveau la box lui donne {available} : opsifier deploy {target} --wait",
  "deps.node.choose":
    "Donnez Node.js {line} à la box : opsifier box set {target} node={line} --deploy --wait",
  "deps.node.none": "Ce panneau n'a pas encore de version qui convienne.",
  "deps.unknownProject":
    "Pas de tel projet dans l'espace de travail. La dernière vérification a trouvé {places}.",
  "deps.unknownPackage":
    "Absent de la dernière vérification : {names}. Elle ne liste que les paquets qui ont quelque chose à signaler, et opsifier deps check la refait.",
  "deps.exactUsage":
    "Indique chaque paquet une seule fois avec sa version, par exemple nom@1.2.3, sans --latest.",
  "deps.nothingToUpdate": "Rien à mettre à jour.",
  "deps.noUpdate": "{name} {current} n'a pas de version plus récente.",
  "deps.noLatest":
    "{name} {current} n'a pas de version au-delà de ce que son projet autorise. Retirez --latest.",
  "deps.notAllowed":
    "{name} {current} est la version la plus récente que son projet autorise. --latest le passe en {latest}, ce qui peut demander des changements dans le code.",
  "deps.tooMany": "Mise à jour des {count} premiers. Relancez pour les {rest} autres.",
  "deps.updated": "Mis à jour : {count} sur {total}.",
  "deps.stayed": "{name} reste en {version}.",
  "deps.stayedWhy": "{name} reste en {version} : {reason}",
  "deps.lostPatches":
    "ces correctifs ne s'appliquent plus à la version demandée, et les modifications qu'ils apportent seraient perdues : {patches}",
  "deps.refusedPatches":
    "Avec --allow-broken-patches, un paquet refusé à cause d'un correctif est mis à jour quand même. Le correctif est ensuite à refaire, ou à retirer.",
  "deps.withoutPatches":
    "{name} est en {version} sans ce que ces correctifs y changent : {patches}. Refaites-les pour cette version, ou retirez ceux dont elle n'a pas besoin.",
  "deps.leftHeld":
    "Toujours vulnérables, car le projet n'autorise pas de version plus récente : {names}. --latest va au-delà, ce qui peut demander des changements dans le code.",
  "deps.leftStuck": "Toujours vulnérables, sans version plus récente où aller : {names}.",
  "deps.nextCommit":
    "Les nouvelles versions ne sont que dans l'espace de travail. Vérifiez que le projet fonctionne toujours, puis faites un commit : opsifier git {target}",
  "usage.depsChoice": "Dites quoi mettre à jour : --package <nom>, --vulnerable ou --all.",
  "usage.depsProject":
    "Plusieurs projets ont des mises à jour : {places}. Choisissez avec --folder ou --manager.",
  "usage.manager": "Gestionnaire de paquets inconnu : « {value} ». Utilisez {managers}.",

  "git.notLinked": "aucun, opsifier git link <adresse> en donne un à la box",
  "git.noKey": "pas encore de clé SSH, opsifier git key en crée une",
  "git.hasKey": "clé SSH {fingerprint}",
  "git.noToken": "pas de jeton d'accès : de quoi lire un dépôt public, pas y pousser",
  "git.hasToken": "jeton d'accès de {username}, enregistré le {date}",
  "git.detached": "aucune, la copie est sur le commit {commit}",
  "git.branchAlone": "{branch}, que le dépôt n'a pas",
  "git.branch": "{branch}, {ahead} en avance et {behind} en retard sur la branche {follows} du dépôt",
  "git.branchLevel": "{branch}, au même point que la branche {follows} du dépôt",
  "git.unfinished":
    "Un {operation} a été commencé dans la console : terminez-le ou abandonnez-le là-bas d'abord.",
  "git.otherOrigin": "Cette copie vient de {origin}, et non du dépôt lié.",
  "git.unreadable": "Git ne peut pas lire {folder} : {detail}",
  "git.noRepository": "Pas encore de dépôt dans {folder}.",
  "git.notCloned": "Pas encore de dépôt dans {folder} : opsifier git clone {target} l'y met.",
  "git.nextStartHook":
    "Cette box a un hook de démarrage, passé avant l'arrivée de ces fichiers : opsifier restart {target} --wait le relance sur eux.",
  "git.noChanges": "Aucun changement à mettre dans un commit.",
  "git.changes": "Changements à mettre dans un commit : {count}",
  "git.moreChanges": "Non listés : {count}.",
  "git.commits": "Commits à pousser : {count}",
  "git.kind.added": "ajouté",
  "git.kind.modified": "modifié",
  "git.kind.deleted": "supprimé",
  "git.kind.conflicted": "en conflit",
  "git.kind.submodule": "sous-module",
  "git.kind.nested": "dépôt à l'intérieur",
  "git.linked": "{target} travaille désormais avec {url}.",
  "git.nextKey": "Ensuite : opsifier git key {target} crée la clé à ajouter au dépôt.",
  "git.nextToken":
    "Ensuite, sauf si le dépôt est public : opsifier git token {target} enregistre de quoi l'ouvrir.",
  "git.unlinked": "{target} n'est plus lié à aucun dépôt. Ses fichiers restent dans l'espace de travail.",
  "git.linkFirst": "{target} n'est lié à aucun dépôt : opsifier git link {target} <adresse>",
  "git.takesKey": "{url} s'ouvre avec une clé SSH, et non avec un jeton : opsifier git key {target}",
  "git.takesToken": "{url} s'ouvre avec un jeton d'accès, et non avec une clé : opsifier git token {target}",
  "git.keyHint": "Ajoutez cette clé à {url}, avec le droit d'écriture pour que la box puisse pousser.",
  "git.keyHintRead": "Ajoutez cette clé à {url}, pour que la box puisse le lire.",
  "git.bitbucketKey":
    "Sur Bitbucket Cloud, une clé d'accès ne fait que lire. Pour pousser, liez la box à l'adresse https:// du dépôt, puis opsifier git token {target}. Ses adresses SSH commencent par git@ssh.bitbucket.org: depuis décembre 2026.",
  "git.keyDeleted": "La clé de {target} est supprimée. Retirez-la aussi du dépôt.",
  "git.tokenPrompt": "Jeton d'accès pour {url} : ",
  "git.tokenSaved": "{target} ouvre désormais son dépôt avec le jeton de {username}.",
  "git.tokenDeleted":
    "Le jeton de {target} est supprimé du panneau. Il reste valable jusqu'à sa révocation là où il a été créé.",
  "git.nextTest": "Pour l'essayer : opsifier git test {target}",
  "git.canWrite": "La box peut lire le dépôt et y pousser.",
  "git.readOnly": "La box peut lire le dépôt, mais pas y pousser : {reason}",
  "git.cannotRead": "La box ne peut pas lire le dépôt : {reason}",
  "git.remoteBranches": "Branche principale : {main}. Branches : {branches}",
  "git.binary": "{path} est un fichier binaire, {kind}.",
  "git.truncated": "[…] La suite n'est pas affichée.",
  "git.leftOut": "Laissés de côté, à régler d'abord dans la console : {files}",
  "git.moreToCommit":
    "Cette box a {count} changements de plus, trop nombreux pour être listés : ils restent pour un autre commit.",
  "git.nothingToCommit": "Aucun changement à mettre dans un commit.",
  "git.unchanged": "Aucun changement à mettre dans un commit pour {files}.",
  "git.needsBranch": "Aucune branche n'est active : opsifier git branch <nom> en change.",
  "git.noCommit": "Il n'y a encore aucun commit.",
  "git.pullFirst": "{branch} a {count} commits que cette box n'a pas : lancez d'abord opsifier git pull.",
  "git.nothingToPush": "Rien à pousser : {branch} a déjà tous les commits.",
  "confirm.gitPush":
    "Cela envoie les nouveaux commits de la box ({count}, le dernier {commit}) à la branche {branch} de {url}. Relancez avec --yes pour confirmer.",
  "confirm.gitPushBranch":
    "Cela met la branche {branch} de {url} au commit {commit}. Relancez avec --yes pour confirmer.",
  "confirm.gitReplace":
    "Cela remplace les fichiers déjà dans l'espace de travail de {target} que le dépôt contient aussi. Relancez avec --yes pour confirmer.",
  "confirm.gitUnlink":
    "Le panneau oublie alors le dépôt de {target}, avec sa clé et son jeton. Les fichiers restent dans l'espace de travail. Relancez avec --yes pour confirmer.",
  "confirm.gitNewKey":
    "La clé actuelle de la box n'ouvre plus le dépôt, jusqu'à ce que la nouvelle y soit ajoutée. Relancez avec --yes pour confirmer.",
  "confirm.gitDeleteKey":
    "La box n'ouvre plus son dépôt une fois sa clé supprimée. Relancez avec --yes pour confirmer.",
  "confirm.gitDeleteToken":
    "{target} n'ouvre plus son dépôt une fois son jeton supprimé. Relancez avec --yes pour confirmer.",
  "usage.gitSecret":
    "L'adresse contient un mot de passe ou un jeton. Retirez-le : opsifier git token le demande sans l'afficher.",
  "usage.gitUsername": "Indiquez à quel utilisateur appartient le jeton de {url}, avec --username.",
  "usage.gitToken": "Aucun jeton n'a été donné.",
  "usage.keyBothWays": "Indiquez --new ou --delete, pas les deux.",
  "usage.gitFiles":
    "Dites quoi mettre dans le commit : --all, ou --file <chemin> pour chaque fichier ou dossier.",
  "usage.gitMessage": "Donnez son message au commit avec -m.",
  "usage.gitAuthor":
    "Git ne connaît aucun nom ni adresse dans cette box : donnez-les avec --author 'Ada Lovelace <ada@example.com>'.",
  "usage.gitAuthorForm":
    "Écrivez l'auteur sous la forme 'Ada Lovelace <ada@example.com>', et non « {value} ».",

  "box.heading": "{target} : box, {preset}",
  "box.noPreset": "sans point de départ",
  "box.serves": "sert {folder}",
  "box.limits": "{memory} Mo de mémoire, fichiers jusqu'à {upload} Mo, {time} s par requête",
  "box.noHook": "aucun",
  "box.hookLines": "lignes : {count}",
  "box.pending": "Au prochain déploiement :",
  "box.change.security": "mise à jour de sécurité",
  "box.change.upgrade": "mise à niveau",
  "box.change.modules": "modules",
  "box.change.configuration": "configuration",
  "box.issues": "À corriger avant tout build :",
  "box.not_deployed": "{target} n'est pas encore déployé : opsifier deploy {target} --wait",
  "box.not_running": "{target} ne tourne pas, et cela se passe à l'intérieur : opsifier start {target}",
  "box.saved": "{target} : enregistré. La box a désormais :",
  "box.takenAway": "Retirées de la liste, car la nouvelle version les a déjà ou ne les prend pas : {names}.",
  "box.presetApplied": "{target} : réglé comme {preset}.",
  "box.noProcesses":
    "{target} n'a aucun processus : opsifier box process set {target} <nom> --command <commande>",
  "box.notReachable": "{target} ne répond pas : voici seulement ce qui est enregistré.",
  "box.systemProcess": "lancé par la box elle-même",
  "box.unknownProcess": "Aucun processus ne s'appelle {name}. La box a {names}.",
  "box.processSaved": "{target} : processus {name} enregistré.",
  "box.processRemoved": "{target} : processus {name} retiré.",
  "box.processOn": "{target} : processus {name} activé.",
  "box.processOff": "{target} : processus {name} désactivé.",
  "box.processRestart": "{target} : redémarrage de {name} en file, action {action} ({status}).",
  "box.hookSaved": "{target} : hook {hook} enregistré.",
  "box.hookRemoved": "{target} : hook {hook} retiré.",
  "process.running": "en marche",
  "process.restarting": "en redémarrage",
  "process.stopped": "arrêté",
  "process.disabled": "désactivé",
  "process.unknown": "inconnu",
  "editor.off": "{target} : IDE désactivé. opsifier box editor token {target} l'active avec un jeton.",
  "editor.no_token":
    "{target} : IDE activé, mais personne ne peut encore entrer. opsifier box editor token {target} émet un jeton.",
  "editor.expired":
    "{target} : le jeton de l'IDE a expiré le {date}. opsifier box editor token {target} en émet un nouveau.",
  "editor.open": "{target} : l'IDE s'ouvre avec son jeton, jusqu'au {date}.",
  "usage.boxPreset": "Point de départ inconnu : « {value} ». Utilisez {presets}.",
  "usage.boxNothing": "Dites ce qui change, comme php=8.4, python=off, --add redis ou --memory 512.",
  "usage.boxModule":
    "Réglage de module invalide : « {value} ». Écrivez php=8.4, node=on ou python=off. Modules : {modules}. nginx prend on ou off.",
  "usage.boxExtension":
    "Aucun module connu ici n'a « {value} » : opsifier box available liste ce qu'ils ont. Une extension plus récente que cette ligne de commande s'écrit avec son module : php:{value}.",
  "usage.boxModuleOff": "{value} demande {module}, que cette box n'a pas : ajoutez {module}=on.",
  "usage.processCommand": "{name} est un nouveau processus : donnez-lui sa commande avec --command.",
  "usage.hook": "Hook inconnu : « {value} ». Une box a build et start.",
  "usage.tokenLifetime":
    "Durée de jeton invalide : « {value} ». Utilisez des heures, des jours ou des semaines, comme 12h ou 7d.",
  "confirm.boxPreset":
    "Cela remplace les modules, les processus et les hooks de {target} par ceux de {preset}. Les fichiers de l'espace de travail restent. Relancez avec --yes pour confirmer.",
  "confirm.removeProcess": "Cela retire le processus {name} de {target}. Relancez avec --yes pour confirmer.",
  "confirm.removeHook": "Cela retire le hook {hook} de {target}. Relancez avec --yes pour confirmer.",
  "confirm.editorToken":
    "Cela affiche un jeton qui ouvre l'IDE de {target}, et met fin au précédent. Relancez avec --yes pour confirmer.",
};
