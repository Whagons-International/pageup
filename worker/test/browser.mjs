import { runtime, account } from "./runtime.mjs";
import { spawn } from "node:child_process";
const { mf, port, db } = await runtime();
try {
  const owner = account("bob");
  const folders = [
    "Archive",
    "Engineering",
    "NCA",
    "Personal",
    "Product reviews",
    "Research",
    "Studio",
    "Whagons",
  ];
  const id = (prefix, i) =>
    prefix + "-019aa111-0000-7111-8111-" + String(i).padStart(12, "0");
  for (const [n, name] of folders.entries()) {
    await db
      .prepare(
        "INSERT INTO items(id,account,kind,name,color,updated) VALUES (?,?,'folder',?,?,?)",
      )
      .bind(
        id("d", n),
        owner,
        name,
        ["teal", "blue", "orange", "violet", "blue", "yellow", "pink", "teal"][
          n
        ],
        new Date().toISOString(),
      )
      .run();
  }
  await db.prepare("INSERT INTO items(id,account,kind,name,owner,updated) VALUES (?,?,'folder','PR artifacts','system:pr-artifacts',?)")
    .bind(id("d", 99),owner,new Date().toISOString()).run();
  await db.prepare("INSERT INTO items(id,account,kind,name,original,parent,updated,shared) VALUES (?,?,'file','after-list.png','after-list.png',?,?,1)")
    .bind(id("f", 5000),owner,id("d", 99),new Date().toISOString()).run();
  // Exercise pagination and old-link search on a large library without
  // passing any real titles, accounts or file content to the browser.
  await db
    .prepare(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4000)
  INSERT INTO items(id,account,kind,name,original,type,size,parent,updated,shared,revision)
  SELECT printf('f-019aa111-0000-7111-8111-%012d',n),?,'file',
  printf('Meeting notes %d.txt',n),printf('Meeting notes %d.txt',n),'text/plain',n*1048,
  printf('d-019aa111-0000-7111-8111-%012d',n%8),strftime('%Y-%m-%dT%H:%M:%SZ','now',printf('-%d minutes',n)),n%3<>0,1 FROM seq`,
    )
    .bind(owner)
    .run();
  const child = spawn(process.execPath, ["test/drive-browser.cjs", port], {
    stdio: "inherit",
    env: { ...process.env, PAGEUP_LARGE_TEST: "1" },
  });
  process.exitCode = await new Promise((resolve) =>
    child.once("exit", (code) => resolve(code ?? 1)),
  );
} finally {
  await mf.dispose();
}
