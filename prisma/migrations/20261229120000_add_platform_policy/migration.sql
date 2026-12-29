-- CreateTable
CREATE TABLE "PlatformPolicyState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL,
    "document" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformPolicyState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformPolicyChange" (
    "version" INTEGER NOT NULL,
    "requestId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "undoesVersion" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformPolicyChange_pkey" PRIMARY KEY ("version")
);

-- CreateTable
CREATE TABLE "PlatformPolicyRuntime" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "appliedVersion" INTEGER NOT NULL,
    "appliedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3) NOT NULL,
    "refusal" TEXT,

    CONSTRAINT "PlatformPolicyRuntime_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlatformPolicyChange_requestId_key" ON "PlatformPolicyChange"("requestId");
