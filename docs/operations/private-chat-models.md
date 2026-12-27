# Checking chat models on a private Hub

Memory reads the model inventory from the API container. Its loopback address belongs to that container. If Ollama runs on the host, use a trusted host address that is reachable inside the API's private network. Keep the backend private.

For an Ollama-backed deployment, run this from the Memory checkout with Compose pointed at the isolated project. The check reads the local inventory, prints only a count and exits with an error when discovery fails. It does not pull a model or send a prompt.

```sh
docker compose exec -T api node --input-type=module - < scripts/check-private-ollama.mjs
```

To test a candidate before touching the running configuration, add `-e OLLAMA_HOST=http://ollama:11434` after `-T`, replacing the example with the operator's internal endpoint. A container on an internal-only bridge may need that bridge's host gateway. Recheck the address if the network is recreated. Use this check only for a local Ollama deployment. A saved provider override may select a different endpoint.

Back up the private Compose settings, then set the tested `OLLAMA_HOST` on the API service and recreate it together with any service sharing its network namespace. Rerun the check without the override. Restore the saved settings and recreate the same services if discovery fails.

Finally, sign in to Memory and open a saved event. Check that the app's authenticated request to `/api/llm/models` succeeds and lists chat choices. The inventory can also include embedding models. A raw browser request without the app's authentication headers does not test the signed-in path.
