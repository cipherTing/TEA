package dev.tea.androidhelper.helper

import org.junit.Assert.assertEquals
import org.junit.Test

class AnchorContainerResolverTest {
    private val w = 1080
    private val h = 2400

    private fun n(
        idx: Int,
        parent: Int?,
        bounds: BoundsBox,
        scrollable: Boolean = false,
        anchor: Boolean = false,
        target: Boolean = false,
        visible: Boolean = true,
    ) = AnchorNodeInfo(
        index = idx,
        parentIndex = parent,
        bounds = bounds,
        isScrollable = scrollable,
        isVisible = visible,
        isAnchorMatch = anchor,
        isTargetMatch = target,
    )

    @Test
    fun `scopes repeated buttons to the card containing anchor_text inside a scrollable list`() {
        val nodes = listOf(
            n(0, null, BoundsBox(0, 200, 1080, 2200), scrollable = true),
            n(1, 0, BoundsBox(20, 220, 1060, 520)), // card 1
            n(2, 1, BoundsBox(40, 250, 600, 320), anchor = false), // "深夜点歌房"
            n(3, 1, BoundsBox(800, 300, 1020, 420), target = true), // "进入" #1
            n(4, 0, BoundsBox(20, 540, 1060, 840)), // card 2
            n(5, 4, BoundsBox(40, 570, 600, 640), anchor = true), // "聊天交友房"
            n(6, 4, BoundsBox(800, 620, 1020, 740), target = true), // "进入" #2
        )
        val res = AnchorContainerResolver.resolve(nodes, w, h)
        assertEquals(AnchorResolution.Matched(targetIndices = listOf(6), anchorCount = 1), res)
    }

    @Test
    fun `scopes unlabeled switch to its settings row without scrollable container`() {
        val nodes = listOf(
            n(0, null, BoundsBox(0, 0, 1080, 2400)), // full screen root
            n(1, 0, BoundsBox(0, 300, 1080, 480)), // row 1
            n(2, 1, BoundsBox(40, 340, 500, 420), anchor = true), // "消息免打扰"
            n(3, 1, BoundsBox(880, 340, 1020, 420), target = true), // Switch 1
            n(4, 0, BoundsBox(0, 480, 1080, 660)), // row 2
            n(5, 4, BoundsBox(40, 520, 500, 600)), // "音效增强"
            n(6, 4, BoundsBox(880, 520, 1020, 600), target = true), // Switch 2
        )
        val res = AnchorContainerResolver.resolve(nodes, w, h)
        assertEquals(AnchorResolution.Matched(targetIndices = listOf(3), anchorCount = 1), res)
    }

    @Test
    fun `never climbs into scrollable list or oversized screen root when card lacks target`() {
        // Case 1: RecyclerView stops climb before leaking into sibling card #2
        val listNodes = listOf(
            n(0, null, BoundsBox(0, 200, 1080, 2200), scrollable = true),
            n(1, 0, BoundsBox(20, 220, 1060, 520)),
            n(2, 1, BoundsBox(40, 250, 600, 320), anchor = true), // anchor in card 1, no "进入" here
            n(3, 0, BoundsBox(20, 540, 1060, 840)),
            n(4, 3, BoundsBox(800, 620, 1020, 740), target = true), // "进入" in card 2
        )
        assertEquals(
            AnchorResolution.Matched(targetIndices = emptyList(), anchorCount = 1),
            AnchorContainerResolver.resolve(listNodes, w, h),
        )

        // Case 2: Non-scrollable screen stops climb before full-screen >75% height root
        val staticNodes = listOf(
            n(0, null, BoundsBox(0, 0, 1080, 2400)),
            n(1, 0, BoundsBox(0, 300, 1080, 480)),
            n(2, 1, BoundsBox(40, 340, 500, 420), anchor = true),
            n(3, 0, BoundsBox(0, 500, 1080, 680)),
            n(4, 3, BoundsBox(880, 540, 1020, 620), target = true),
        )
        assertEquals(
            AnchorResolution.Matched(targetIndices = emptyList(), anchorCount = 1),
            AnchorContainerResolver.resolve(staticNodes, w, h),
        )
    }

    @Test
    fun `returns AnchorNotFound when no visible node matches anchor_text`() {
        val nodes = listOf(
            n(0, null, BoundsBox(0, 0, 1080, 500)),
            n(1, 0, BoundsBox(40, 100, 400, 200), target = true),
        )
        assertEquals(AnchorResolution.AnchorNotFound, AnchorContainerResolver.resolve(nodes, w, h))
    }
}
