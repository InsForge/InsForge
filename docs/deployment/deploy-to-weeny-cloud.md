---
title: "Self-Host InsForge on Weeny Cloud"
description: "Self-host InsForge on a Weeny Cloud VM with Docker Compose."
---

# Self-Host InsForge on Weeny Cloud

This guide walks through self-hosting the InsForge platform on a [Weeny Cloud](https://weeny.cloud) server.

<Note>
  **This deploys InsForge itself, not the app you built.** If you just want to take your app live, use [Sites](/core-concepts/sites/overview) instead.
</Note>

## Prerequisites

- A Weeny Cloud server sized for the Docker Compose stack. See the [deployment recipe](https://weeny.cloud/recipes/insforge) for sizing and persistent storage requirements.

## 1. Deploy the stack

[Deploy InsForge on Weeny Cloud](https://weeny.cloud/deploy/insforge) to start InsForge, PostgreSQL, PostgREST, and the Deno runtime on your server.

## 2. Sign in

Open the private HTTPS URL. Use the generated administrator password to sign in. The [deployment recipe](https://weeny.cloud/recipes/insforge) shows where to find the password and the persistent data.
