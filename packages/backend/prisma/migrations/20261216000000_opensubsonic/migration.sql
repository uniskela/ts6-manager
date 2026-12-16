-- OpenSubsonic (Navidrome) library references. Existing songs gain a nullable reported path.
ALTER TABLE "Song" ADD COLUMN "subsonicPath" TEXT;

CREATE TABLE "OpenSubsonicSettings" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT 0,
    "url" TEXT,
    "username" TEXT,
    "password" TEXT,
    "musicFolder" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OpenSubsonicSettings_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OpenSubsonicSettings_serverConfigId_key" ON "OpenSubsonicSettings"("serverConfigId");
