package dev.tea.androidhelper.helper

internal data class AnchorNodeInfo(
    val index: Int,
    val parentIndex: Int?,
    val bounds: BoundsBox,
    val isScrollable: Boolean,
    val isVisible: Boolean,
    val isAnchorMatch: Boolean,
    val isTargetMatch: Boolean,
)

internal sealed interface AnchorResolution {
    data object AnchorNotFound : AnchorResolution
    data class Matched(val targetIndices: List<Int>, val anchorCount: Int) : AnchorResolution
}

/**
 * Pure subtree container resolver for relative anchor selectors (`anchor_text`).
 *
 * Starting from each visible node matching the anchor caption, walks upward step-by-step
 * to the smallest enclosing container that contains at least one matching target control,
 * stopping immediately before entering a `scrollable` list container or an oversized screen-wide
 * root so siblings in other list items never leak in.
 */
internal object AnchorContainerResolver {
    fun resolve(
        nodes: List<AnchorNodeInfo>,
        screenWidth: Int,
        screenHeight: Int,
        maxClimbDepth: Int = 6,
    ): AnchorResolution {
        val anchorIndices = nodes.indices.filter { nodes[it].isVisible && nodes[it].isAnchorMatch }
        if (anchorIndices.isEmpty()) return AnchorResolution.AnchorNotFound

        val childrenByParent = HashMap<Int, MutableList<Int>>()
        for (i in nodes.indices) {
            val parent = nodes[i].parentIndex ?: continue
            childrenByParent.getOrPut(parent) { mutableListOf() }.add(i)
        }

        val collected = LinkedHashSet<Int>()
        for (anchorIdx in anchorIndices) {
            var cur: Int? = anchorIdx
            var depth = 0
            while (cur != null && depth <= maxClimbDepth) {
                val node = nodes[cur]
                if (depth > 0) {
                    if (node.isScrollable) break
                    val h = node.bounds.height
                    val w = node.bounds.width
                    if (screenHeight > 0 && h > screenHeight * 0.75) break
                    if (depth >= 2 && screenHeight > 0 && screenWidth > 0 &&
                        h > screenHeight * 0.65 && w > screenWidth * 0.85
                    ) {
                        break
                    }
                    if (depth >= 2 && node.parentIndex == null && screenHeight > 0 &&
                        h > screenHeight * 0.65
                    ) {
                        break
                    }
                }

                val subMatches = collectTargetsInSubtree(cur, nodes, childrenByParent)
                val siblingOrDescMatches = subMatches.filter { it != anchorIdx }
                if (siblingOrDescMatches.isNotEmpty()) {
                    collected.addAll(siblingOrDescMatches)
                    break
                }
                if (depth == 0 && subMatches.isNotEmpty()) {
                    collected.addAll(subMatches)
                    break
                }

                cur = node.parentIndex
                depth++
            }
        }
        return AnchorResolution.Matched(targetIndices = collected.toList(), anchorCount = anchorIndices.size)
    }

    private fun collectTargetsInSubtree(
        rootIdx: Int,
        nodes: List<AnchorNodeInfo>,
        childrenByParent: Map<Int, List<Int>>,
    ): List<Int> {
        val out = mutableListOf<Int>()
        fun dfs(idx: Int) {
            val node = nodes[idx]
            if (node.isVisible && node.isTargetMatch) {
                out.add(idx)
            }
            val children = childrenByParent[idx] ?: return
            for (childIdx in children) {
                dfs(childIdx)
            }
        }
        dfs(rootIdx)
        return out
    }
}
