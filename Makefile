# Build and publish the image to a private registry.
#
# Machine-specific settings live in local.mk (gitignored), e.g.:
#   REGISTRY = registry.example.com
#   CA_FILES = /path/to/root_ca.crt /path/to/intermediate_ca.crt
-include local.mk

IMAGE_NAME ?= conexia/monica-mcp
IMAGE       = $(REGISTRY)/$(IMAGE_NAME)
PLATFORMS  ?= linux/amd64,linux/arm64
BUILDER    ?= monica-mcp-builder
SERIES     ?= 1.0
# Left empty, `make push` uses the next free $(SERIES).N in the registry.
VERSION    ?=

.PHONY: help test builder version push config

help:
	@echo "make test      typecheck + tests, in a container"
	@echo "make version   print the next version"
	@echo "make push      test, then build and publish :<version> and :latest"

test:
	docker build --target test -t monica-mcp:test .

config:
	@test -n "$(REGISTRY)" || { echo "Set REGISTRY in local.mk (see the top of the Makefile)"; exit 1; }
	@mkdir -p .buildkit
	@cat $(CA_FILES) /dev/null > .buildkit/ca.pem
	@printf '[registry."%s"]\n  ca = ["%s"]\n' "$(REGISTRY)" "$(CURDIR)/.buildkit/ca.pem" > .buildkit/buildkitd.toml

# The buildx builder runs in its own container and doesn't see the host's trusted
# CAs, so it gets the registry's CA when it is created. If the CA changes, run
# `docker buildx rm monica-mcp-builder` and it is created again.
builder: config
	@docker buildx inspect $(BUILDER) >/dev/null 2>&1 || \
	  docker buildx create --name $(BUILDER) --driver docker-container \
	    $(if $(CA_FILES),--buildkitd-config .buildkit/buildkitd.toml) --bootstrap

# 404 means "never published" (start at .0); any other failure aborts, so a version
# is never reused because the registry was unreachable.
version: config
	@code=$$(curl -sS -m 20 $(if $(CA_FILES),--cacert .buildkit/ca.pem) -o .buildkit/tags.json -w '%{http_code}' \
	  "https://$(REGISTRY)/v2/$(IMAGE_NAME)/tags/list") || exit 1; \
	case $$code in 200|404) ;; *) echo "registry answered HTTP $$code" >&2; exit 1;; esac; \
	last=$$(grep -oE '"$(subst .,\.,$(SERIES))\.[0-9]+"' .buildkit/tags.json | tr -d '"' | awk -F. '{print $$NF}' | sort -n | tail -1); \
	if [ -z "$$last" ]; then echo "$(SERIES).0"; else echo "$(SERIES).$$((last + 1))"; fi

push: builder test
	@test -z "$$(git status --porcelain)" || { echo "Commit your changes first: the image records the commit it was built from."; exit 1; }
	@set -e; \
	V="$(VERSION)"; [ -n "$$V" ] || V=$$($(MAKE) --no-print-directory version); \
	echo "Publishing $(IMAGE):$$V and :latest ($$(git rev-parse --short HEAD))"; \
	docker buildx build --builder $(BUILDER) --platform $(PLATFORMS) \
	  --label org.opencontainers.image.version=$$V \
	  --label org.opencontainers.image.revision=$$(git rev-parse HEAD) \
	  -t $(IMAGE):$$V -t $(IMAGE):latest --push .; \
	echo "Published $(IMAGE):$$V"
